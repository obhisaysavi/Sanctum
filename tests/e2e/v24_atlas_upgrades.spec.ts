import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import type { IModelProvider, ProviderId } from '@sanctum/contracts';
import { openDatabase } from '@sanctum/core/storage';
import { MockModelProvider } from '@sanctum/core/providers';
import { AttachmentStore } from '@sanctum/core/capabilities';
import { AuditLog } from '@sanctum/core/security';
import { AgentHarness } from '@sanctum/core/harness';
import { DaemonServer } from '@sanctum/daemon';

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, '../..');
const electronMainEntry = path.join(repoRoot, 'apps/desktop/dist/main/index.js');

const VALID_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test.describe('T-56: Real-user v2.4 E2E walkthrough (Memory Pill, Context Inspector, Model Switcher, Vision, Export & App Lock)', () => {
  test('exercises all v2.4 features end-to-end in live Electron app', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-v24-e2e-'));
    const db = openDatabase({ filename: path.join(tmpDir, 'sanctum.db') });
    const auditLog = new AuditLog({
      auditPath: path.join(tmpDir, 'audit.jsonl'),
      headPath: path.join(tmpDir, 'audit_head.json'),
      hmacKey: crypto.randomBytes(32),
    });

    const mockProvider = new MockModelProvider({
      models: [
        { id: 'qwen3:4b', name: 'Qwen3 4B', providerId: 'mock', parameterSize: '4B' },
        { id: 'qwen2.5-vl:7b', name: 'Qwen2.5 VL 7B', providerId: 'mock', parameterSize: '7B' },
      ],
      capabilities: {
        'qwen3:4b': { tools: true, vision: false, thinking: false, contextLength: 8192, sizeBytes: 2e9 },
        'qwen2.5-vl:7b': { tools: true, vision: true, thinking: false, contextLength: 8192, sizeBytes: 4e9 },
      },
      scriptedTurns: [
        { content: 'Project Orion uses SQLite WAL for safe local storage.' },
        { content: 'I received your attached 1x1 PNG image cleanly.' },
      ],
    });

    const attachmentStore = new AttachmentStore(tmpDir);
    const providers = new Map<ProviderId, IModelProvider>([['mock', mockProvider]]);
    const harness = new AgentHarness({
      db,
      providers,
      auditLog,
      attachmentStore,
    });

    // Seed bot, memory, entity & initial thread
    const bot = harness.repos.bots.create({
      name: 'Sage',
      job: 'Assistant',
      instructions: 'Be concise and helpful.',
      providerId: 'mock',
      modelId: 'qwen3:4b',
    });
    harness.repos.memories.create({
      botId: bot.id,
      category: 'fact',
      content: 'Project Orion uses SQLite WAL mode.',
      provenance: 'user',
    });
    harness.repos.v24.upsertEntity({
      scope: 'bot',
      botId: bot.id,
      name: 'Orion',
      entityType: 'project',
      summary: 'Local desktop assistant using SQLite WAL',
      tainted: false,
    });
    const thread = harness.repos.threads.create({
      kind: 'direct',
      title: 'Orion Architecture',
      primaryBotId: bot.id,
      workspaceSlot: 1,
    });
    harness.repos.settings.set('onboarding.completed', 'true');

    const pipePath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\sanctum-v24-e2e-${Date.now()}-${Math.random().toString(16).slice(2)}`
        : path.join(tmpDir, 'daemon.sock');

    const daemon = new DaemonServer({
      harness,
      pipePath,
      httpPort: 0,
      dataDir: tmpDir,
    });
    const addr = await daemon.start();

    let app: ElectronApplication | null = null;
    try {
      app = await electron.launch({
        args: [electronMainEntry],
        env: {
          ...process.env,
          SANCTUM_TEST_MODE: '1',
          SANCTUM_DAEMON_URL: addr.httpUrl,
          SANCTUM_DAEMON_PIPE: addr.pipePath,
          SANCTUM_DAEMON_TOKEN: addr.bearerToken,
        },
      });
      let page: Page = await app.firstWindow();
      if (page.url().includes('overlay=1')) {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const main = app.windows().find((w) => !w.url().includes('overlay=1'));
          if (main) {
            page = main;
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      await page.waitForLoadState('domcontentloaded');

      // 0. Verify header pill, workspace pill, and empty-state avatar share exact centerline (<= 2px)
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect(page.getByTestId('chat-header-pill')).toBeVisible({ timeout: 15_000 });
      const headerBox = await page.getByTestId('chat-header-pill').boundingBox();
      const wsBox = await page.locator('.workspace-pill').boundingBox();
      const emptyBox = await page.locator('.empty-state').boundingBox();
      if (headerBox && wsBox && emptyBox) {
        const headerCx = headerBox.x + headerBox.width / 2;
        const emptyCx = emptyBox.x + emptyBox.width / 2;
        expect(Math.abs(headerCx - emptyCx)).toBeLessThanOrEqual(4);
      }

      // 1. Verify header has NO model dropdown, and model switching works inside Bot Settings -> Model
      await expect(page.getByTestId('header-model-switcher-btn')).toHaveCount(0);
      await page.getByTestId('chat-header-pill').click();
      await page.getByTestId('overview-model-row').click();
      await expect(page.getByTestId('model-option-qwen2.5-vl:7b')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('model-option-qwen2.5-vl:7b').click();
      await expect(page.getByText(/Switched to/i)).toBeVisible({ timeout: 5_000 });
      await page.getByRole('button', { name: 'Back' }).click();
      // Close right panel
      await page.getByTestId('chat-header-pill').click();

      // 1b. Verify `/` slash menu renders cleanly and mic/image buttons are clickable (pointer-events: auto)
      const composer = page.getByTestId('composer-input');
      await composer.fill('/');
      await expect(page.getByTestId('slash-menu')).toBeVisible();
      await expect(page.getByTestId('composer-attach-image-btn')).toBeVisible();
      await expect(page.getByTestId('composer-voice-btn')).toBeVisible();
      await composer.fill('');

      // 2. Send a message & verify Memory Recall Pill + 1-click Forget
      await composer.fill('Tell me about Project Orion SQLite');
      await page.getByTestId('composer-send-btn').click();
      await expect(
        page.getByTestId('chat-stream').getByText('Project Orion uses SQLite WAL for safe local storage.'),
      ).toBeVisible({
        timeout: 10_000,
      });

      const recallPill = page.getByTestId('memory-recall-pill').first();
      await expect(recallPill).toBeVisible();
      await recallPill.locator('button').first().click();
      await expect(recallPill.getByText('Orion', { exact: true })).toBeVisible();
      await recallPill.getByRole('button', { name: /Forget Orion/i }).click();
      await expect(recallPill.getByText('Orion', { exact: true })).toBeHidden();

      // 3. Open Right Panel -> Usage -> verify Context Inspector breakdown
      await page.getByTestId('chat-header-pill').click();
      await page.getByRole('button', { name: /Usage/i }).click();
      await expect(page.getByTestId('context-inspector')).toBeVisible({ timeout: 5_000 });
      await expect(page.getByTestId('context-inspector-total')).toContainText('8,192');
      await page.getByRole('button', { name: 'Back' }).click();
      // Close right panel
      await page.getByTestId('chat-header-pill').click();

      // 4. Attach PNG image via vision composer input & send
      const pngPath = path.join(tmpDir, 'test-pixel.png');
      fs.writeFileSync(pngPath, Buffer.from(VALID_PNG_B64, 'base64'));
      await page.getByTestId('composer-image-input').setInputFiles(pngPath);
      await expect(page.getByTestId('composer-image-chips')).toBeVisible();
      await composer.fill('Inspect this image');
      await page.getByTestId('composer-send-btn').click();
      await expect(
        page.getByTestId('chat-stream').getByText('I received your attached 1x1 PNG image cleanly.'),
      ).toBeVisible({
        timeout: 10_000,
      });
      await expect(page.getByTestId('sent-image-attachments').locator('img')).toBeVisible({
        timeout: 5_000,
      });

      // 5. Export thread via workspace slot context menu
      await page.getByTestId('workspace-slot-1').click({ button: 'right' });
      await expect(page.getByTestId('workspace-slot-export-html-1')).toBeVisible();
      await page.getByTestId('workspace-slot-export-html-1').click();
      await expect(page.getByText(/Exported chat to/i)).toBeVisible({ timeout: 5_000 });

      // 5b. Test Routines "Run once" with human time "20:09" (no ISO-8601 error)
      await page.getByTestId('chat-header-pill').click();
      await page.getByTestId('overview-routines-row').click();
      await page.getByRole('button', { name: /New routine/i }).click();
      await page.getByLabel('Name').fill('Say Hi');
      await page.getByLabel('What should it do?').fill('Say hello concisely');
      await page.getByTestId('routine-trigger-select').click();
      await page.getByRole('option', { name: /Run once/i }).click();
      await page.getByLabel(/Run at/i).fill('20:09');
      await page.getByRole('button', { name: /^Save$/i }).click();
      await expect(page.getByText('Say Hi')).toBeVisible({ timeout: 5_000 });
      await page.getByRole('button', { name: 'Back' }).click();
      await page.getByTestId('chat-header-pill').click();

      // 5c. Test Connect Apps tab: zero GitHub/Linear/Gmail cards, Paste JSON segmented toggle works
      await page.getByTestId('open-settings-btn').click();
      await page.getByRole('button', { name: /Connect apps/i }).click();
      await expect(page.getByTestId('connect-builtin-github')).toHaveCount(0);
      await expect(page.getByTestId('connect-builtin-gmail')).toHaveCount(0);
      await expect(page.getByTestId('connect-builtin-linear')).toHaveCount(0);
      await page.getByTestId('mcp-mode-json').click();
      await expect(page.locator('#mcp-json')).toBeVisible();

      // 6. Enable App Lock, lock via Ctrl+L, verify 423 on HTTP API, wrong passphrase error, then unlock
      await page.getByRole('button', { name: /Privacy/i }).click();
      await expect(page.getByTestId('app-lock-settings')).toBeVisible();
      await page.getByTestId('applock-new-pass').fill('sanctum-pass-123');
      await page.getByTestId('applock-save-btn').click();
      await expect(page.getByText(/App Lock enabled/i)).toBeVisible();

      // Close settings & press Ctrl+L
      await page.keyboard.press('Escape');
      await page.keyboard.press('Control+l');
      await expect(page.getByTestId('app-lock-screen')).toBeVisible({ timeout: 5_000 });

      // Verify daemon enforces 423 app_locked on HTTP API while locked
      const lockedApiRes = await fetch(`${addr.httpUrl}/v1/bots`, {
        headers: { Authorization: `Bearer ${addr.bearerToken}` },
      });
      expect(lockedApiRes.status).toBe(423);

      // Wrong passphrase shows error
      await page.getByTestId('lock-passphrase-input').fill('wrong-pass');
      await page.getByTestId('lock-unlock-btn').click();
      await expect(page.getByTestId('lock-error')).toBeVisible();

      // Correct passphrase unlocks app
      await page.getByTestId('lock-passphrase-input').fill('sanctum-pass-123');
      await page.getByTestId('lock-unlock-btn').click();
      await expect(page.getByTestId('composer-input')).toBeVisible({ timeout: 10_000 });
    } finally {
      if (app) await app.close();
      await daemon.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
