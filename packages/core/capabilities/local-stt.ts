import fs from 'node:fs';
import path from 'node:path';

export interface LocalSttModelOption {
  readonly id: 'moonshine-tiny' | 'whisper-tiny-en';
  readonly hfRepoId: string;
  readonly name: string;
  readonly sizeLabel: string;
  readonly sizeMb: number;
  readonly description: string;
  readonly recommended: boolean;
}

export const LOCAL_STT_MODELS: readonly LocalSttModelOption[] = [
  {
    id: 'moonshine-tiny',
    hfRepoId: 'onnx-community/moonshine-tiny-ONNX',
    name: 'Moonshine Tiny (q8)',
    sizeLabel: '~28 MB',
    sizeMb: 28,
    description: 'Ultra-fast English speech-to-text optimized for CPU-only laptops.',
    recommended: true,
  },
  {
    id: 'whisper-tiny-en',
    hfRepoId: 'onnx-community/whisper-tiny.en',
    name: 'Whisper Tiny English (q8)',
    sizeLabel: '~41 MB',
    sizeMb: 41,
    description: 'Compact OpenAI Whisper English model with solid everyday accuracy.',
    recommended: false,
  },
] as const;

export interface LocalSttStatus {
  readonly installed: boolean;
  readonly activeModelId: string | null;
  readonly downloading: boolean;
  readonly downloadingModelId: string | null;
  readonly progressPct: number;
  readonly error: string | null;
  readonly models: readonly LocalSttModelOption[];
}

export interface LocalSttEngineOptions {
  readonly dataDir: string;
  readonly isOfflineMode?: () => boolean;
  readonly getPersistedModelId?: () => string | null;
  readonly setPersistedModelId?: (modelId: string) => void;
}

type AsrPipelineFn = (
  audio: Float32Array,
  options?: Record<string, unknown>,
) => Promise<{ text?: string } | Array<{ text?: string }>>;

/**
 * Decode 16 kHz mono Int16 PCM (raw or standard 44-byte WAV container) base64
 * into a normalized Float32Array in [-1, 1] for @huggingface/transformers ASR.
 */
export function decodePcm16Base64ToFloat32(base64: string): Float32Array {
  const buf = Buffer.from(base64.replace(/^data:[^;]+;base64,/, '').trim(), 'base64');
  let offset = 0;
  // Strip RIFF/WAVE header if present
  if (
    buf.length >= 44 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WAVE'
  ) {
    offset = 44;
    // Scan for 'data' chunk if non-standard header size
    let pos = 12;
    while (pos + 8 <= buf.length) {
      const chunkId = buf.toString('ascii', pos, pos + 4);
      const chunkSize = buf.readUInt32LE(pos + 4);
      if (chunkId === 'data') {
        offset = pos + 8;
        break;
      }
      pos += 8 + chunkSize;
    }
  }
  const sampleCount = Math.floor((buf.length - offset) / 2);
  const float32 = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    const sample = buf.readInt16LE(offset + i * 2);
    float32[i] = sample < 0 ? sample / 32768 : sample / 32767;
  }
  return float32;
}

/**
 * Built-in local Speech-to-Text engine backed by @huggingface/transformers
 * (onnxruntime-node CPU). Downloads < 100 MB quantized ONNX models from Hugging
 * Face on user request and runs 100% offline thereafter with zero external sidecars.
 */
export class LocalSttEngine {
  public readonly cacheDir: string;
  private readonly isOfflineMode: () => boolean;
  private readonly getPersistedModelId?: () => string | null;
  private readonly setPersistedModelId?: (modelId: string) => void;

  private activeModelId: string | null = null;
  private downloading = false;
  private downloadingModelId: string | null = null;
  private progressPct = 0;
  private lastError: string | null = null;
  private loadedPipeline: { modelId: string; fn: AsrPipelineFn } | null = null;

  constructor(options: LocalSttEngineOptions) {
    this.cacheDir = path.resolve(options.dataDir, 'models', 'stt');
    this.isOfflineMode = options.isOfflineMode ?? (() => false);
    this.getPersistedModelId = options.getPersistedModelId;
    this.setPersistedModelId = options.setPersistedModelId;

    const saved = this.getPersistedModelId?.();
    if (saved && this.isModelCachedOnDisk(saved)) {
      this.activeModelId = saved;
    } else {
      for (const m of LOCAL_STT_MODELS) {
        if (this.isModelCachedOnDisk(m.id)) {
          this.activeModelId = m.id;
          break;
        }
      }
    }
  }

  private ensureCacheDir(): void {
    if (!fs.existsSync(this.cacheDir)) {
      fs.mkdirSync(this.cacheDir, { recursive: true });
    }
    const marker = path.join(this.cacheDir, '.sanctum-owned');
    if (!fs.existsSync(marker)) {
      fs.writeFileSync(
        marker,
        JSON.stringify({ kind: 'directory', component: 'local-stt', createdAt: new Date().toISOString() }),
        'utf8',
      );
    }
  }

  private findModelSpec(modelId: string): LocalSttModelOption | null {
    return LOCAL_STT_MODELS.find((m) => m.id === modelId) ?? null;
  }

  public isModelCachedOnDisk(modelId: string): boolean {
    const spec = this.findModelSpec(modelId);
    if (!spec) return false;
    const modelDir = path.join(this.cacheDir, ...spec.hfRepoId.split('/'));
    if (!fs.existsSync(modelDir)) return false;
    try {
      const onnxDir = path.join(modelDir, 'onnx');
      if (fs.existsSync(onnxDir)) {
        return fs.readdirSync(onnxDir).some((f) => f.endsWith('.onnx'));
      }
      return fs.readdirSync(modelDir).some((f) => f.endsWith('.onnx') || f === 'config.json');
    } catch {
      return false;
    }
  }

  public getStatus(): LocalSttStatus {
    const installed = Boolean(this.activeModelId && this.isModelCachedOnDisk(this.activeModelId));
    return {
      installed,
      activeModelId: installed ? this.activeModelId : null,
      downloading: this.downloading,
      downloadingModelId: this.downloadingModelId,
      progressPct: this.progressPct,
      error: this.lastError,
      models: LOCAL_STT_MODELS,
    };
  }

  public async downloadModel(modelId: string): Promise<LocalSttStatus> {
    const spec = this.findModelSpec(modelId);
    if (!spec) {
      throw new Error(`Unknown local STT model "${modelId}".`);
    }
    if (this.isOfflineMode() && !this.isModelCachedOnDisk(modelId)) {
      throw new Error('Offline Mode is active. Disable Offline Mode to download the voice model.');
    }
    if (this.downloading) {
      return this.getStatus();
    }

    this.ensureCacheDir();
    this.downloading = true;
    this.downloadingModelId = spec.id;
    this.progressPct = 5;
    this.lastError = null;

    try {
      const transformers = await import('@huggingface/transformers');
      transformers.env.cacheDir = this.cacheDir;
      transformers.env.allowLocalModels = true;
      transformers.env.allowRemoteModels = true;

      const pipe = (await transformers.pipeline('automatic-speech-recognition', spec.hfRepoId, {
        dtype: 'q8',
        progress_callback: (info: { progress?: number; status?: string }) => {
          if (typeof info?.progress === 'number' && Number.isFinite(info.progress)) {
            this.progressPct = Math.max(this.progressPct, Math.min(99, Math.round(info.progress)));
          }
        },
      })) as unknown as AsrPipelineFn;

      this.loadedPipeline = { modelId: spec.id, fn: pipe };
      this.activeModelId = spec.id;
      this.progressPct = 100;
      this.setPersistedModelId?.(spec.id);
      return this.getStatus();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      this.downloading = false;
      this.downloadingModelId = null;
    }
  }

  public async transcribePcm16Base64(
    audioBase64: string,
  ): Promise<{ text: string; language: string; durationSeconds: number }> {
    const status = this.getStatus();
    if (!status.installed || !status.activeModelId) {
      throw new Error('Built-in local voice model is not downloaded yet.');
    }
    const spec = this.findModelSpec(status.activeModelId);
    if (!spec) {
      throw new Error('Active local STT model specification not found.');
    }

    const float32 = decodePcm16Base64ToFloat32(audioBase64);
    if (float32.length === 0) {
      return { text: '', language: 'en', durationSeconds: 0 };
    }
    const durationSeconds = Number((float32.length / 16000).toFixed(2));

    let fn: AsrPipelineFn;
    if (this.loadedPipeline && this.loadedPipeline.modelId === spec.id) {
      fn = this.loadedPipeline.fn;
    } else {
      const transformers = await import('@huggingface/transformers');
      transformers.env.cacheDir = this.cacheDir;
      transformers.env.allowLocalModels = true;
      transformers.env.allowRemoteModels = false;
      fn = (await transformers.pipeline('automatic-speech-recognition', spec.hfRepoId, {
        dtype: 'q8',
        local_files_only: true,
      })) as unknown as AsrPipelineFn;
      this.loadedPipeline = { modelId: spec.id, fn };
    }

    const output = await fn(float32);
    const text = Array.isArray(output)
      ? output.map((o) => o?.text ?? '').join(' ').trim()
      : (output?.text ?? '').trim();

    return {
      text,
      language: 'en',
      durationSeconds,
    };
  }
}
