import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import {
  createEditCacheUri,
  JenkinsEditSessionManager,
  resolveEditStorageUri,
  SESSION_META_FILENAME,
  type JenkinsEditUi
} from '../../src/document/JenkinsEditSessionManager';
import type { JenkinsClientPool } from '../../src/jenkins/JenkinsClientPool';

describe('JenkinsEditSessionManager', () => {
  let tmpRoot: string;
  let storageUri: vscode.Uri;
  let getPipelineScript: ReturnType<typeof vi.fn>;
  let updatePipelineScript: ReturnType<typeof vi.fn>;
  let clientPool: { get: ReturnType<typeof vi.fn> };
  let mockUi: JenkinsEditUi;
  let manager: JenkinsEditSessionManager;
  let instanceConfig: { id: string; label: string; readOnly: boolean };

  beforeEach(async () => {
    tmpRoot = join(tmpdir(), `jenkins-edit-test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    await mkdir(tmpRoot, { recursive: true });
    storageUri = vscode.Uri.file(tmpRoot);

    instanceConfig = { id: 'inst-1', label: 'Test Jenkins', readOnly: false };
    getPipelineScript = vi.fn().mockResolvedValue({
      script: 'pipeline { echo "hello" }',
      sandbox: true,
      scriptSource: 'stored'
    });
    updatePipelineScript = vi.fn().mockResolvedValue(undefined);

    clientPool = {
      get: vi.fn().mockResolvedValue({
        config: instanceConfig,
        getPipelineScript,
        updatePipelineScript
      })
    };

    mockUi = {
      openFile: vi.fn().mockImplementation(async (uri: vscode.Uri) => {
        return {
          uri,
          fileName: uri.fsPath,
          getText: () => 'pipeline { echo "hello" }'
        } as unknown as vscode.TextDocument;
      }),
      showStatus: vi.fn(),
      showSuccess: vi.fn().mockResolvedValue(undefined),
      showError: vi.fn().mockResolvedValue(undefined),
      promptUnsyncedClose: vi.fn().mockResolvedValue('discard')
    };

    manager = new JenkinsEditSessionManager({
      storageUri,
      clientPool: clientPool as unknown as JenkinsClientPool,
      ui: mockUi,
      debounceMs: 10
    });
  });

  afterEach(async () => {
    manager.dispose();
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  describe('resolveEditStorageUri', () => {
    it('uses workspace .jenkins-edit folder when workspace exists', () => {
      const workspaceFolders = [
        { uri: vscode.Uri.file('/workspace/project'), name: 'project', index: 0 }
      ];
      const globalStorage = vscode.Uri.file('/global/storage');
      const resolved = resolveEditStorageUri(globalStorage, workspaceFolders);
      expect(resolved.fsPath).toBe(join('/workspace/project', '.jenkins-edit'));
    });

    it('falls back to globalStorageUri when no file workspace folder exists', () => {
      const globalStorage = vscode.Uri.file('/global/storage');
      const resolved = resolveEditStorageUri(globalStorage, undefined);
      expect(resolved.fsPath).toBe(globalStorage.fsPath);
    });
  });

  describe('openPipelineScript', () => {
    it('downloads pipeline script to local cache file and creates .session.json', async () => {
      const doc = await manager.openPipelineScript('inst-1', 'job-alpha');
      expect(doc).toBeDefined();
      expect(getPipelineScript).toHaveBeenCalledWith('job-alpha');
      expect(mockUi.openFile).toHaveBeenCalled();

      const session = manager.getSessionByKey('inst-1', 'job-alpha');
      expect(session).toBeDefined();
      expect(session?.baseScript).toBe('pipeline { echo "hello" }');

      // Verify file and metadata exist on local disk
      const diskContent = await readFile(session!.localUri.fsPath, 'utf8');
      expect(diskContent).toBe('pipeline { echo "hello" }');

      const metaRaw = await readFile(join(dirname(session!.localUri.fsPath), SESSION_META_FILENAME), 'utf8');
      const meta = JSON.parse(metaRaw) as { instanceId: string; jobFullName: string };
      expect(meta.instanceId).toBe('inst-1');
      expect(meta.jobFullName).toBe('job-alpha');
    });

    it('returns existing open document when opened twice', async () => {
      const doc1 = await manager.openPipelineScript('inst-1', 'job-alpha');
      const doc2 = await manager.openPipelineScript('inst-1', 'job-alpha');
      expect(doc1.uri.fsPath).toBe(doc2.uri.fsPath);
      expect(getPipelineScript).toHaveBeenCalledTimes(1);
    });
  });

  describe('handleSavedDocument (Save & Auto-Sync)', () => {
    it('automatically uploads modified script to Jenkins on save', async () => {
      await manager.openPipelineScript('inst-1', 'job-alpha');
      const session = manager.getSessionByKey('inst-1', 'job-alpha')!;

      // Simulate editor edit on disk
      await writeFile(session.localUri.fsPath, 'pipeline { echo "updated" }', 'utf8');

      // Trigger save handler
      await manager.handleSavedDocument({ uri: session.localUri });

      // Wait for debounce and upload drain
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(updatePipelineScript).toHaveBeenCalledWith('job-alpha', 'pipeline { echo "updated" }');
      expect(session.baseScript).toBe('pipeline { echo "updated" }');
      expect(session.syncState).toBe('idle');
      expect(mockUi.showSuccess).toHaveBeenCalled();
    });

    it('blocks save and reports error when instance is readOnly', async () => {
      instanceConfig.readOnly = true;
      await manager.openPipelineScript('inst-1', 'job-alpha');
      const session = manager.getSessionByKey('inst-1', 'job-alpha')!;

      await writeFile(session.localUri.fsPath, 'pipeline { echo "modified" }', 'utf8');
      await manager.handleSavedDocument({ uri: session.localUri });

      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(updatePipelineScript).not.toHaveBeenCalled();
      expect(session.syncState).toBe('failed');
      expect(mockUi.showError).toHaveBeenCalled();
    });
  });

  describe('Crash / Killed Process Recovery & Orphan Cleanup', () => {
    it('recovers session from .session.json and syncs when IDE restarts after crash', async () => {
      // Step 1: Open session and create files
      await manager.openPipelineScript('inst-1', 'job-crash-test');
      const session = manager.getSessionByKey('inst-1', 'job-crash-test')!;
      const localUri = session.localUri;

      // Step 2: Simulate IDE killed without proper tab close: dispose manager (clears memory)
      manager.dispose();

      // Step 3: Simulate VS Code restoring the open tab on startup
      Object.defineProperty(vscode.workspace, 'textDocuments', {
        value: [{ uri: localUri } as unknown as vscode.TextDocument],
        configurable: true,
        writable: true
      });

      const newManager = new JenkinsEditSessionManager({
        storageUri,
        clientPool: clientPool as unknown as JenkinsClientPool,
        ui: mockUi,
        debounceMs: 10
      });

      // Wait for startup recovery
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Assert session was recovered automatically on startup
      expect(newManager.getSessionByLocalPath(localUri.fsPath)).toBeDefined();

      // User edits the restored file and saves
      await writeFile(localUri.fsPath, 'pipeline { echo "recovered-after-crash" }', 'utf8');
      await newManager.handleSavedDocument({ uri: localUri });

      await new Promise((resolve) => setTimeout(resolve, 50));

      // Assert session was recovered and uploaded to Jenkins
      expect(updatePipelineScript).toHaveBeenCalledWith('job-crash-test', 'pipeline { echo "recovered-after-crash" }');
      expect(newManager.getSessionByLocalPath(localUri.fsPath)).toBeDefined();

      newManager.dispose();
    });

    it('cleans up unopened stale cache directories on startup', async () => {
      // Open a file to create cache directory
      await manager.openPipelineScript('inst-1', 'job-stale');
      const session = manager.getSessionByKey('inst-1', 'job-stale')!;
      const sessionDir = dirname(session.localUri.fsPath);

      manager.dispose();

      // Ensure directory exists on disk
      expect(await readFile(session.localUri.fsPath, 'utf8')).toBe('pipeline { echo "hello" }');

      // Create new manager on startup with no open docs
      const newManager = new JenkinsEditSessionManager({
        storageUri,
        clientPool: clientPool as unknown as JenkinsClientPool,
        ui: mockUi,
        debounceMs: 10
      });

      // Wait for async cleanup
      await new Promise((resolve) => setTimeout(resolve, 50));

      // The stale unopened directory should have been cleaned up
      const dirExists = await readFile(session.localUri.fsPath, 'utf8').then(() => true, () => false);
      expect(dirExists).toBe(false);

      newManager.dispose();
    });
  });

  describe('handleClosedDocument (Cleanup)', () => {
    it('unregisters session and deletes local cache file when editor is closed', async () => {
      await manager.openPipelineScript('inst-1', 'job-alpha');
      const session = manager.getSessionByKey('inst-1', 'job-alpha')!;
      const localPath = session.localUri.fsPath;

      expect(manager.getSessionByLocalPath(localPath)).toBeDefined();

      await manager.handleClosedDocument({ uri: session.localUri });

      expect(manager.getSessionByLocalPath(localPath)).toBeUndefined();
      expect(manager.getSessionByKey('inst-1', 'job-alpha')).toBeUndefined();

      // Verify local file was removed from disk
      const fileExists = await readFile(localPath, 'utf8').then(() => true, () => false);
      expect(fileExists).toBe(false);
    });
  });
});
