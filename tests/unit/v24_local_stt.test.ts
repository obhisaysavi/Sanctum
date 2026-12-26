import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import {
  LOCAL_STT_MODELS,
  LocalSttEngine,
  decodePcm16Base64ToFloat32,
} from '@sanctum/core';

describe('Built-in <100MB LocalSttEngine', () => {
  let tmpDir: string | null = null;

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    tmpDir = null;
  });

  it('offers curated <100MB Hugging Face ONNX models and decodes 16kHz PCM WAV cleanly', () => {
    expect(LOCAL_STT_MODELS.length).toBeGreaterThanOrEqual(2);
    for (const m of LOCAL_STT_MODELS) {
      expect(m.sizeMb).toBeLessThan(100);
    }

    // Build a minimal 44-byte RIFF/WAVE header + 4 Int16 samples
    const wav = Buffer.alloc(44 + 8);
    wav.write('RIFF', 0, 'ascii');
    wav.writeUInt32LE(36 + 8, 4);
    wav.write('WAVE', 8, 'ascii');
    wav.write('fmt ', 12, 'ascii');
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16000, 24);
    wav.writeUInt32LE(32000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36, 'ascii');
    wav.writeUInt32LE(8, 40);
    wav.writeInt16LE(0, 44);
    wav.writeInt16LE(32767, 46);
    wav.writeInt16LE(-32768, 48);
    wav.writeInt16LE(16384, 50);

    const f32 = decodePcm16Base64ToFloat32(wav.toString('base64'));
    expect(f32.length).toBe(4);
    expect(f32[0]).toBeCloseTo(0, 4);
    expect(f32[1]).toBeCloseTo(1, 4);
    expect(f32[2]).toBeCloseTo(-1, 4);
    expect(f32[3]).toBeCloseTo(0.5, 2);
  });

  it('refuses remote model download when Offline Mode is enabled', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-stt-test-'));
    const engine = new LocalSttEngine({
      dataDir: tmpDir,
      isOfflineMode: () => true,
    });
    expect(engine.getStatus().installed).toBe(false);
    await expect(engine.downloadModel('moonshine-tiny')).rejects.toThrow(/Offline Mode/i);
  });
});
