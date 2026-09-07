import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as vscode from 'vscode';
import type { JenkinsInstanceConfigManager } from '../config/JenkinsInstanceConfigManager';
import { t } from '../i18n/t';
import { Unsupported } from '../jenkins/errors';
import type { JenkinsClientPool } from '../jenkins/JenkinsClientPool';
import { formatError } from '../utils/errors';
import { asRedactedLog, noopLog, type AtJenkinsLog } from '../utils/logger';

export type JenkinsEditSyncState = 'idle' | 'pending' | 'uploading' | 'failed';

export interface JenkinsEditSessionMeta {
  instanceId: string;
  jobFullName: string;
  createdAt: number;
}

export interface JenkinsEditSession {
  key: string;
  instanceId: string;
  jobFullName: string;
  localUri: vscode.Uri;
  baseScript: string;
  syncState: JenkinsEditSyncState;
  uploadInProgress: boolean;
  pendingUpload: boolean;
  uploadTask: Promise<void> | undefined;
  debounceTimer: ReturnType<typeof setTimeout> | undefined;
  lastError: string | undefined;
}

export interface JenkinsEditUi {
  openFile(uri: vscode.Uri, jobFullName: string): Promise<vscode.TextDocument>;
  showStatus(state: JenkinsEditSyncState, message: string): void;
  showSuccess?(jobFullName: string, message: string): Promise<void>;
  showError?(jobFullName: string, message: string): Promise<void>;
  promptUnsyncedClose?(jobFullName: string): Promise<'keep' | 'discard'>;
}

export interface JenkinsEditSessionManagerOptions {
  storageUri: vscode.Uri;
  clientPool: JenkinsClientPool;
  configManager?: JenkinsInstanceConfigManager;
  ui?: JenkinsEditUi;
  debounceMs?: number;
  log?: AtJenkinsLog;
}

export const SESSION_META_FILENAME = '.session.json';

export function buildEditSessionKey(instanceId: string, jobFullName: string): string {
  return `${instanceId}:${jobFullName}`;
}

export function safePreviewName(name: string): string {
  return name.replace(/[<>:"\\/|?*\x00-\x1f]/g, '_');
}

export function createEditCacheUri(
  storageUri: vscode.Uri,
  instanceId: string,
  jobFullName: string
): vscode.Uri {
  const hash = createHash('sha256').update(`${instanceId}:${jobFullName}`).digest('hex').slice(0, 8);
  const safeInstance = safePreviewName(instanceId);
  const safeJob = safePreviewName(jobFullName);
  return vscode.Uri.joinPath(storageUri, safeInstance, `${safeJob}_${hash}`, 'Jenkinsfile');
}

export function resolveEditStorageUri(
  globalStorageUri: vscode.Uri,
  workspaceFolders: readonly vscode.WorkspaceFolder[] | undefined
): vscode.Uri {
  const fileWorkspace = workspaceFolders?.find((folder) => folder.uri.scheme === 'file');
  return fileWorkspace ? vscode.Uri.joinPath(fileWorkspace.uri, '.jenkins-edit') : globalStorageUri;
}

export class JenkinsEditSessionManager implements vscode.Disposable {
  private readonly sessionsByKey = new Map<string, JenkinsEditSession>();
  private readonly sessionsByLocalPath = new Map<string, JenkinsEditSession>();
  private readonly disposables: Array<{ dispose(): void }> = [];
  private readonly debounceMs: number;
  private readonly ui: JenkinsEditUi;
  private readonly log: AtJenkinsLog;

  constructor(private readonly options: JenkinsEditSessionManagerOptions) {
    this.debounceMs = options.debounceMs ?? 750;
    this.log = asRedactedLog(options.log ?? noopLog);
    this.ui = options.ui ?? createVscodeJenkinsEditUi();

    this.disposables.push(
      vscode.workspace.onDidSaveTextDocument((document) => {
        void this.handleSavedDocument(document);
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        void this.handleClosedDocument(document);
      }),
      vscode.window.tabGroups.onDidChangeTabs((event) => {
        void this.handleClosedTabs(event.closed);
      })
    );

    // Clean up stale orphaned cache directories from previously killed IDE processes,
    // and recover sessions for any tabs restored by VS Code.
    void this.cleanupAndRecoverOrphanCache();
  }

  async openPipelineScript(instanceId: string, jobFullName: string): Promise<vscode.TextDocument> {
    const key = buildEditSessionKey(instanceId, jobFullName);
    const existing = this.sessionsByKey.get(key);
    if (existing) {
      return await this.ui.openFile(existing.localUri, existing.jobFullName);
    }

    const client = await this.options.clientPool.get(instanceId);
    let pipeline;
    try {
      pipeline = await client.getPipelineScript(jobFullName);
    } catch (error) {
      if (error instanceof Unsupported) {
        throw error;
      }
      throw new Error(formatError(error));
    }

    const localUri = createEditCacheUri(this.options.storageUri, instanceId, jobFullName);
    const sessionDir = dirname(localUri.fsPath);
    await mkdir(sessionDir, { recursive: true });
    await writeFile(localUri.fsPath, pipeline.script, 'utf8');

    // Write session metadata for crash recovery
    const meta: JenkinsEditSessionMeta = {
      instanceId,
      jobFullName,
      createdAt: Date.now()
    };
    await writeFile(join(sessionDir, SESSION_META_FILENAME), JSON.stringify(meta, null, 2), 'utf8');

    const session: JenkinsEditSession = {
      key,
      instanceId,
      jobFullName,
      localUri,
      baseScript: pipeline.script,
      syncState: 'idle',
      uploadInProgress: false,
      pendingUpload: false,
      uploadTask: undefined,
      debounceTimer: undefined,
      lastError: undefined
    };

    this.sessionsByKey.set(key, session);
    this.sessionsByLocalPath.set(localUri.fsPath, session);

    const document = await this.ui.openFile(localUri, jobFullName);
    return document;
  }

  getSessionByLocalPath(localPath: string): JenkinsEditSession | undefined {
    return this.sessionsByLocalPath.get(localPath);
  }

  getSessionByKey(instanceId: string, jobFullName: string): JenkinsEditSession | undefined {
    return this.sessionsByKey.get(buildEditSessionKey(instanceId, jobFullName));
  }

  async handleSavedDocument(document: Pick<vscode.TextDocument, 'uri'> & { fileName?: string }): Promise<void> {
    let session = this.sessionsByLocalPath.get(document.uri.fsPath);
    if (!session) {
      session = await this.tryRecoverSession(document.uri.fsPath);
    }
    if (!session) {
      return;
    }
    this.scheduleUpload(session);
  }

  async handleClosedDocument(document: Pick<vscode.TextDocument, 'uri'> & { fileName?: string }): Promise<void> {
    const session = this.sessionsByLocalPath.get(document.uri.fsPath);
    if (session) {
      await this.closeSession(session);
      return;
    }

    // If session was not in memory but file is inside an orphaned cache folder, clean it up
    await this.tryCleanOrphanFile(document.uri.fsPath);
  }

  async handleClosedTabs(tabs: readonly vscode.Tab[]): Promise<void> {
    for (const tab of tabs) {
      const localPath = getTabInputUri(tab)?.fsPath;
      if (!localPath) {
        continue;
      }
      const session = this.sessionsByLocalPath.get(localPath);
      if (session) {
        await this.closeSession(session);
      } else {
        await this.tryCleanOrphanFile(localPath);
      }
    }
  }

  dispose(): void {
    for (const session of this.sessionsByKey.values()) {
      if (session.debounceTimer) {
        clearTimeout(session.debounceTimer);
      }
    }
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.sessionsByKey.clear();
    this.sessionsByLocalPath.clear();
  }

  async deleteSessionCache(session: JenkinsEditSession): Promise<void> {
    try {
      const sessionDir = dirname(session.localUri.fsPath);
      await rm(sessionDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  }

  /**
   * Attempts to recover an active session for a file if IDE was restarted/restored.
   */
  async tryRecoverSession(localPath: string): Promise<JenkinsEditSession | undefined> {
    try {
      const sessionDir = dirname(localPath);
      const metaPath = join(sessionDir, SESSION_META_FILENAME);
      const metaRaw = await readFile(metaPath, 'utf8');
      const meta = JSON.parse(metaRaw) as JenkinsEditSessionMeta;
      if (!meta.instanceId || !meta.jobFullName) {
        return undefined;
      }

      const key = buildEditSessionKey(meta.instanceId, meta.jobFullName);
      let content = '';
      try {
        content = await readFile(localPath, 'utf8');
      } catch {
        // File may not exist yet
      }

      const session: JenkinsEditSession = {
        key,
        instanceId: meta.instanceId,
        jobFullName: meta.jobFullName,
        localUri: vscode.Uri.file(localPath),
        baseScript: content,
        syncState: 'idle',
        uploadInProgress: false,
        pendingUpload: false,
        uploadTask: undefined,
        debounceTimer: undefined,
        lastError: undefined
      };

      this.sessionsByKey.set(key, session);
      this.sessionsByLocalPath.set(localPath, session);
      this.log.info(`Recovered Jenkins edit session for ${meta.instanceId}/${meta.jobFullName}`);
      return session;
    } catch {
      return undefined;
    }
  }

  private async tryCleanOrphanFile(localPath: string): Promise<void> {
    try {
      const sessionDir = dirname(localPath);
      const metaPath = join(sessionDir, SESSION_META_FILENAME);
      const hasMeta = await stat(metaPath).then(() => true, () => false);
      if (hasMeta) {
        await rm(sessionDir, { recursive: true, force: true });
      }
    } catch {
      // Ignore cleanup error
    }
  }

  /**
   * On startup, checks storage directory. For open tabs, recovers sessions; for unopened stale folders, cleans them up.
   */
  async cleanupAndRecoverOrphanCache(): Promise<void> {
    try {
      const rootPath = this.options.storageUri.fsPath;
      const exists = await stat(rootPath).then(() => true, () => false);
      if (!exists) {
        return;
      }

      const openDocs = new Set<string>();
      for (const doc of vscode.workspace.textDocuments ?? []) {
        if (doc?.uri?.scheme === 'file') {
          openDocs.add(doc.uri.fsPath);
        }
      }

      const instances = await readdir(rootPath, { withFileTypes: true }).catch(() => []);
      for (const inst of instances) {
        if (!inst.isDirectory()) continue;
        const instPath = join(rootPath, inst.name);
        const jobs = await readdir(instPath, { withFileTypes: true }).catch(() => []);

        for (const job of jobs) {
          if (!job.isDirectory()) continue;
          const jobDirPath = join(instPath, job.name);
          const jenkinsfilePath = join(jobDirPath, 'Jenkinsfile');
          const metaPath = join(jobDirPath, SESSION_META_FILENAME);

          const hasMeta = await stat(metaPath).then(() => true, () => false);
          if (!hasMeta) continue;

          if (openDocs.has(jenkinsfilePath)) {
            // Document is restored in an open tab: auto-recover session!
            await this.tryRecoverSession(jenkinsfilePath);
          } else {
            // Not open: purge stale orphan cache from previous killed session
            await rm(jobDirPath, { recursive: true, force: true });
          }
        }
      }
    } catch (e) {
      this.log.error(`Failed to clean/recover orphan cache: ${formatError(e)}`);
    }
  }

  private hasUnsynchronizedState(session: JenkinsEditSession): boolean {
    return (
      session.syncState === 'pending' ||
      session.syncState === 'uploading' ||
      session.syncState === 'failed'
    );
  }

  private unregisterSession(session: JenkinsEditSession): void {
    if (session.debounceTimer) {
      clearTimeout(session.debounceTimer);
      session.debounceTimer = undefined;
    }
    this.sessionsByKey.delete(session.key);
    this.sessionsByLocalPath.delete(session.localUri.fsPath);
  }

  private async closeSession(session: JenkinsEditSession): Promise<void> {
    await this.flushUploadBeforeClose(session);
    if (session.syncState === 'pending' || session.syncState === 'uploading') {
      await this.failSync(session, new Error('Pipeline script sync did not complete before the editor was closed.'));
    }
    if (this.hasUnsynchronizedState(session) && this.ui.promptUnsyncedClose) {
      const choice = await this.ui.promptUnsyncedClose(session.jobFullName);
      if (choice === 'keep') {
        this.unregisterSession(session);
        return;
      }
    }
    this.unregisterSession(session);
    await this.deleteSessionCache(session);
  }

  private scheduleUpload(session: JenkinsEditSession): void {
    session.syncState = 'pending';
    session.pendingUpload = true;
    if (session.debounceTimer) {
      clearTimeout(session.debounceTimer);
    }
    session.debounceTimer = setTimeout(() => {
      session.debounceTimer = undefined;
      void this.startUploadDrain(session);
    }, this.debounceMs);
  }

  private startUploadDrain(session: JenkinsEditSession): Promise<void> {
    if (session.uploadTask) {
      return session.uploadTask;
    }
    const task = this.drainUploadQueue(session).finally(() => {
      if (session.uploadTask === task) {
        session.uploadTask = undefined;
      }
    });
    session.uploadTask = task;
    return task;
  }

  private async flushUploadBeforeClose(session: JenkinsEditSession): Promise<void> {
    if (session.debounceTimer) {
      clearTimeout(session.debounceTimer);
      session.debounceTimer = undefined;
      await this.startUploadDrain(session);
      return;
    }
    if (session.uploadTask) {
      await session.uploadTask;
    }
  }

  private async drainUploadQueue(session: JenkinsEditSession): Promise<void> {
    if (session.uploadInProgress) {
      session.pendingUpload = true;
      return;
    }

    while (session.pendingUpload) {
      session.pendingUpload = false;
      session.uploadInProgress = true;
      session.syncState = 'uploading';
      session.lastError = undefined;
      this.ui.showStatus('uploading', t('Uploading pipeline script...'));

      try {
        const client = await this.options.clientPool.get(session.instanceId);
        const instance =
          client.config ?? (await this.options.configManager?.getInstance(session.instanceId));

        if (instance?.readOnly) {
          throw new Error(
            t('Cannot save pipeline script: controller "{label}" is read-only.', {
              label: instance.label || session.instanceId
            })
          );
        }

        const localContent = await readFile(session.localUri.fsPath, 'utf8');
        await client.updatePipelineScript(session.jobFullName, localContent);
        session.baseScript = localContent;
        session.syncState = 'idle';
        this.ui.showStatus('idle', t('Pipeline script synced to Jenkins'));
        void this.ui.showSuccess?.(
          session.jobFullName,
          t('Pipeline script synced to Jenkins for "{job}".', { job: session.jobFullName })
        );
      } catch (error) {
        await this.failSync(session, error);
      } finally {
        session.uploadInProgress = false;
      }
    }
  }

  private async failSync(session: JenkinsEditSession, error: unknown): Promise<void> {
    session.syncState = 'failed';
    session.lastError = formatError(error);
    this.log.error(
      `Failed to sync pipeline script for ${session.instanceId}/${session.jobFullName}: ${session.lastError}`
    );
    this.ui.showStatus('failed', `Pipeline sync failed: ${session.lastError}`);
    try {
      await this.ui.showError?.(session.jobFullName, session.lastError);
    } catch {
      // Ignore notification errors
    }
  }
}

function getTabInputUri(tab: vscode.Tab): vscode.Uri | undefined {
  const input = tab.input;
  if (typeof input !== 'object' || input === null || !('uri' in input)) {
    return undefined;
  }
  const uri = (input as { uri?: unknown }).uri;
  return uri instanceof vscode.Uri ? uri : undefined;
}

export function createVscodeJenkinsEditUi(): JenkinsEditUi {
  return {
    async openFile(uri, _jobFullName) {
      const document = await vscode.workspace.openTextDocument(uri);
      try {
        await vscode.languages.setTextDocumentLanguage(document, 'groovy');
      } catch {
        // language pack may be absent
      }
      await vscode.window.showTextDocument(document, { preview: false });
      return document;
    },
    showStatus(_state, _message) {
      // Status update hook
    },
    async showSuccess(jobFullName, message) {
      vscode.window.showInformationMessage(message);
    },
    async showError(jobFullName, message) {
      vscode.window.showErrorMessage(
        t('Failed to sync pipeline script for "{job}": {message}', {
          job: jobFullName,
          message
        })
      );
    },
    async promptUnsyncedClose(jobFullName) {
      const keepAction = t('Keep Local Copy');
      const discardAction = t('Discard Local Copy');
      const answer = await vscode.window.showWarningMessage(
        t('Pipeline script has unsynchronized changes: {job}', { job: jobFullName }),
        { modal: true },
        keepAction,
        discardAction
      );
      return answer === discardAction ? 'discard' : 'keep';
    }
  };
}
