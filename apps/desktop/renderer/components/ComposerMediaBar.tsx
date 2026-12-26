import { useEffect, useRef, useState } from 'react';
import { Download, ImagePlus, Mic, Square, X } from 'lucide-react';
import {
  MAX_IMAGE_ATTACHMENT_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  type ChatImageInput,
  type SupportedImageMime,
} from '@sanctum/contracts';

export interface PendingComposerImage extends ChatImageInput {
  readonly localId: string;
  readonly previewUrl: string;
}

interface ComposerMediaBarProps {
  readonly images: ReadonlyArray<PendingComposerImage>;
  readonly onAddImages: (items: PendingComposerImage[]) => void;
  readonly onRemoveImage: (localId: string) => void;
  readonly onTranscriptReady: (text: string) => void;
  readonly onMediaError: (msg: string) => void;
  readonly disabled?: boolean;
}

const ALLOWED_MIMES = new Set<SupportedImageMime>(['image/png', 'image/jpeg', 'image/webp']);

export async function fileToPendingImage(file: File): Promise<PendingComposerImage | null> {
  if (!ALLOWED_MIMES.has(file.type as SupportedImageMime)) {
    throw new Error('Only PNG, JPEG, and WebP images are supported.');
  }
  if (file.size > MAX_IMAGE_ATTACHMENT_BYTES) {
    throw new Error('Image exceeds the 5 MB limit.');
  }
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('Could not read image file.'));
    reader.readAsDataURL(file);
  });
  const base64 = dataUrl.replace(/^data:[^;]+;base64,/, '');
  return {
    localId: `img_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
    mimeType: file.type as SupportedImageMime,
    base64,
    filename: file.name || 'pasted-image.png',
    previewUrl: dataUrl,
  };
}

/**
 * Decode recorded browser audio Blob to 16 kHz mono Int16 PCM WAV base64
 * using built-in Web Audio API (zero ffmpeg dependency on Windows).
 */
async function blobTo16kPcmWavBase64(blob: Blob): Promise<string> {
  const arrayBuf = await blob.arrayBuffer();
  const audioCtx = new AudioContext();
  try {
    const decoded = await audioCtx.decodeAudioData(arrayBuf.slice(0));
    const targetRate = 16000;
    const frameCount = Math.max(1, Math.ceil(decoded.duration * targetRate));
    const offlineCtx = new OfflineAudioContext(1, frameCount, targetRate);
    const src = offlineCtx.createBufferSource();
    src.buffer = decoded;
    src.connect(offlineCtx.destination);
    src.start(0);
    const rendered = await offlineCtx.startRendering();
    const floatData = rendered.getChannelData(0);

    // Encode standard 44-byte RIFF/WAVE Int16 PCM header + samples
    const dataBytes = floatData.length * 2;
    const wavBuf = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(wavBuf);
    const writeStr = (off: number, s: string) => {
      for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, targetRate, true);
    view.setUint32(28, targetRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataBytes, true);

    let offset = 44;
    for (let i = 0; i < floatData.length; i++) {
      const clamped = Math.max(-1, Math.min(1, floatData[i]!));
      view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
      offset += 2;
    }

    const bytes = new Uint8Array(wavBuf);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  } finally {
    await audioCtx.close().catch(() => undefined);
  }
}

export function ComposerMediaBar({
  images,
  onAddImages,
  onRemoveImage,
  onTranscriptReady,
  onMediaError,
  disabled,
}: ComposerMediaBarProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [inlineNotice, setInlineNotice] = useState<string | null>(null);
  const [needsSttDownload, setNeedsSttDownload] = useState(false);
  const [downloadingStt, setDownloadingStt] = useState(false);
  const [downloadPct, setDownloadPct] = useState(0);

  const reportError = (msg: string) => {
    setInlineNotice(msg);
    onMediaError(msg);
  };

  useEffect(() => {
    if (!recording) {
      setSeconds(0);
      return;
    }
    const id = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(id);
  }, [recording]);

  // Poll download progress while downloading local STT model
  useEffect(() => {
    if (!downloadingStt || !window.sanctum?.getLocalSttStatus) return;
    const id = setInterval(() => {
      void window.sanctum?.getLocalSttStatus().then((res) => {
        if (res.ok && res.data.status) {
          setDownloadPct(res.data.status.progressPct);
        }
      });
    }, 600);
    return () => clearInterval(id);
  }, [downloadingStt]);

  // Ctrl+Shift+M push-to-talk toggle
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        void toggleRecording();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const handleDownloadStt = async () => {
    if (!window.sanctum?.downloadLocalStt || downloadingStt) return;
    setDownloadingStt(true);
    setDownloadPct(5);
    setInlineNotice('Downloading local voice model (~28 MB)...');
    try {
      const res = await window.sanctum.downloadLocalStt('moonshine-tiny');
      if (res.ok && res.data.status?.installed) {
        setNeedsSttDownload(false);
        setInlineNotice('Voice model ready! Click the mic to speak.');
      } else {
        reportError(res.data.message ?? 'Could not download voice model.');
      }
    } catch {
      reportError('Could not download voice model.');
    } finally {
      setDownloadingStt(false);
    }
  };

  const handleFilesSelected = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const remaining = MAX_IMAGES_PER_MESSAGE - images.length;
    if (remaining <= 0) {
      reportError(`You can attach up to ${MAX_IMAGES_PER_MESSAGE} images per message.`);
      return;
    }
    const next: PendingComposerImage[] = [];
    for (const file of Array.from(fileList).slice(0, remaining)) {
      try {
        const parsed = await fileToPendingImage(file);
        if (parsed) next.push(parsed);
      } catch (err) {
        reportError(err instanceof Error ? err.message : 'Invalid image.');
      }
    }
    if (next.length > 0) {
      setInlineNotice(null);
      onAddImages(next);
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const toggleRecording = async () => {
    if (disabled || transcribing || downloadingStt) return;
    if (recording && recorderRef.current) {
      recorderRef.current.stop();
      setRecording(false);
      return;
    }

    // Check if local STT model is ready before recording so user gets instant 1-click download
    if (window.sanctum?.getLocalSttStatus) {
      try {
        const stRes = await window.sanctum.getLocalSttStatus();
        if (stRes.ok && stRes.data.status && !stRes.data.status.installed) {
          setNeedsSttDownload(true);
          setInlineNotice('Local voice model not installed yet (~28 MB, runs 100% offline).');
          return;
        }
      } catch {
        // continue and let transcribe route handle
      }
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      reportError('Microphone recording is unavailable in this environment.');
      return;
    }
    setInlineNotice(null);
    setNeedsSttDownload(false);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : 'audio/ogg';
      const recorder = new MediaRecorder(stream, { mimeType });
      chunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunksRef.current, { type: mimeType });
        chunksRef.current = [];
        if (blob.size === 0) return;
        setTranscribing(true);
        try {
          const wavBase64 = await blobTo16kPcmWavBase64(blob);
          const res = await window.sanctum?.transcribeVoice({
            audioBase64: wavBase64,
            mimeType: 'audio/wav',
          });
          if (res?.ok && res.data.text) {
            setInlineNotice(null);
            onTranscriptReady(res.data.text.trim());
          } else if (res?.ok && res.data.text === '') {
            setInlineNotice('No speech detected — try speaking a bit closer to the mic.');
          } else {
            if (res?.status === 503) {
              setNeedsSttDownload(true);
            }
            reportError(
              res?.data.message ??
                'Could not transcribe audio. Make sure the local voice model is downloaded.',
            );
          }
        } catch {
          reportError('Voice transcription failed.');
        } finally {
          setTranscribing(false);
        }
      };
      recorderRef.current = recorder;
      recorder.start();
      setRecording(true);
    } catch {
      reportError('Microphone permission denied or no microphone detected.');
    }
  };

  return (
    <div className="v24-composer-media-wrap">
      {images.length > 0 && (
        <div className="v24-image-chips" data-testid="composer-image-chips">
          {images.map((img) => (
            <div key={img.localId} className="v24-image-chip">
              <img src={img.previewUrl} alt={img.filename ?? 'Attachment'} className="v24-image-thumb" />
              <span className="v24-image-name">{img.filename}</span>
              <button
                type="button"
                className="v24-image-remove"
                onClick={() => onRemoveImage(img.localId)}
                aria-label={`Remove ${img.filename ?? 'image'}`}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="v24-composer-media-actions">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          multiple
          hidden
          onChange={(e) => void handleFilesSelected(e.target.files)}
          data-testid="composer-image-input"
        />
        <button
          type="button"
          className="v24-media-btn"
          disabled={disabled || images.length >= MAX_IMAGES_PER_MESSAGE}
          onClick={() => fileInputRef.current?.click()}
          aria-label="Attach image"
          title="Attach image (PNG, JPG, WebP)"
          data-testid="composer-attach-image-btn"
        >
          <ImagePlus size={16} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={`v24-media-btn${recording ? ' recording' : ''}`}
          disabled={disabled || transcribing || downloadingStt}
          onClick={() => void toggleRecording()}
          aria-label={recording ? 'Stop voice recording' : 'Voice typing (Ctrl+Shift+M)'}
          title={recording ? 'Stop recording' : 'Local voice typing (Ctrl+Shift+M)'}
          data-testid="composer-voice-btn"
        >
          {recording ? <Square size={14} aria-hidden="true" /> : <Mic size={16} aria-hidden="true" />}
          {recording && (
            <span className="v24-rec-timer tabular-nums">
              0:{String(seconds).padStart(2, '0')}
            </span>
          )}
          {transcribing && <span className="v24-rec-timer">Transcribing...</span>}
        </button>
        {needsSttDownload && !downloadingStt && (
          <button
            type="button"
            className="v24-media-btn"
            onClick={() => void handleDownloadStt()}
            data-testid="composer-download-stt-btn"
          >
            <Download size={13} aria-hidden="true" />
            <span>Download Voice (~28 MB)</span>
          </button>
        )}
        {downloadingStt && (
          <span className="v24-media-notice tabular-nums" role="status">
            Downloading voice model... {downloadPct}%
          </span>
        )}
        {inlineNotice && !downloadingStt && (
          <span className="v24-media-notice" role="status" data-testid="composer-media-notice">
            {inlineNotice}
          </span>
        )}
      </div>
    </div>
  );
}
