import { useCallback, useEffect, useState } from 'react';
import { Check, RefreshCw } from 'lucide-react';
import type { Bot, DiscoveredRuntime, ModelInfo, ProviderId } from '@sanctum/contracts';

interface ModelViewProps {
  readonly bot: Bot;
  readonly models: ReadonlyArray<ModelInfo>;
  readonly onSwitchModel: (
    providerId: ProviderId,
    modelId: string,
    runtimeId?: string | null,
  ) => Promise<void>;
}

function mapKindToProviderId(kind: DiscoveredRuntime['kind']): ProviderId {
  if (kind === 'ollama') return 'ollama';
  if (kind === 'lmstudio') return 'lmstudio';
  return 'openai-local';
}

export function ModelView({ bot, models, onSwitchModel }: ModelViewProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [switchedNotice, setSwitchedNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [discovered, setDiscovered] = useState<DiscoveredRuntime[]>([]);
  const [liveModels, setLiveModels] = useState<ModelInfo[]>(() => [...models]);
  const [refreshing, setRefreshing] = useState(false);

  const refreshModels = useCallback(async () => {
    setRefreshing(true);
    try {
      const [modelsRes, discRes] = await Promise.all([
        window.sanctum?.listModels ? window.sanctum.listModels() : Promise.resolve(null),
        window.sanctum?.discoverRuntimes ? window.sanctum.discoverRuntimes() : Promise.resolve(null),
      ]);
      if (modelsRes?.ok && Array.isArray(modelsRes.data.models)) {
        setLiveModels(modelsRes.data.models);
      }
      if (discRes?.ok && Array.isArray(discRes.data.discovered)) {
        setDiscovered(discRes.data.discovered.filter((d) => d.online));
      }
    } catch {
      // ignore offline probe failures
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void refreshModels();
  }, [refreshModels]);

  const merged: ModelInfo[] = [...liveModels];
  for (const m of models) {
    const exists = merged.some(
      (cur) => cur.id === m.id && (cur.runtimeId === m.runtimeId || cur.providerId === m.providerId),
    );
    if (!exists) merged.push(m);
  }
  for (const rt of discovered) {
    const providerId = mapKindToProviderId(rt.kind);
    for (const m of rt.models) {
      const exists = merged.some(
        (cur) => cur.id === m.id && (cur.runtimeId === rt.id || cur.providerId === providerId),
      );
      if (!exists) {
        merged.push({
          id: m.id,
          name: m.name,
          providerId,
          runtimeId: rt.id,
          runtimeKind: rt.kind,
          loaded: m.loaded,
          parameterSize: m.parameterSize,
          quantization: m.quantization,
          family: m.family,
        });
      }
    }
  }

  const list: ModelInfo[] = merged.some((m) => m.id === bot.modelId)
    ? merged
    : [
        {
          id: bot.modelId,
          name: bot.modelId,
          providerId: bot.providerId,
          ...(bot.runtimeId ? { runtimeId: bot.runtimeId } : {}),
        },
        ...merged,
      ];

  const handleSelect = async (model: ModelInfo) => {
    const sameRuntime = (model.runtimeId ?? null) === (bot.runtimeId ?? null);
    if (model.id === bot.modelId && model.providerId === bot.providerId && sameRuntime) return;
    setBusyId(`${model.runtimeId ?? model.providerId}:${model.id}`);
    setError(null);
    setSwitchedNotice(null);
    try {
      if (model.runtimeId && window.sanctum?.upsertRuntime) {
        const rt = discovered.find((d) => d.id === model.runtimeId);
        if (rt) {
          await window.sanctum.upsertRuntime({
            id: rt.id,
            name: rt.name,
            kind: rt.kind,
            baseUrl: rt.baseUrl,
            enabled: true,
            defaultModelId: model.id,
          });
        }
      }
      await onSwitchModel(model.providerId, model.id, model.runtimeId ?? null);
      setSwitchedNotice(`Switched to ${model.name || model.id}. History and memories kept.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not switch model.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="panel-stack" data-testid="panel-model">
      <div className="panel-row-top" style={{ padding: '0 2px' }}>
        <div className="panel-section-label" style={{ margin: 0 }}>
          Local models ({list.length})
        </div>
        <button
          type="button"
          className="btn-secondary"
          style={{ height: 26, padding: '0 8px', fontSize: 12, gap: 5 }}
          disabled={refreshing}
          onClick={() => void refreshModels()}
          data-testid="refresh-models-btn"
        >
          <RefreshCw size={12} aria-hidden="true" />
          <span>{refreshing ? 'Scanning...' : 'Refresh'}</span>
        </button>
      </div>
      <div className="panel-card" role="radiogroup" aria-label="Local model">
        {list.map((model) => {
          const selected =
            model.id === bot.modelId &&
            model.providerId === bot.providerId &&
            (model.runtimeId ? model.runtimeId === bot.runtimeId || !bot.runtimeId : true);
          const metaParts = [
            model.runtimeKind ?? model.providerId,
            model.parameterSize,
            model.quantization,
            model.loaded ? 'Loaded' : null,
          ].filter(Boolean);
          return (
            <button
              key={`${model.runtimeId ?? model.providerId}:${model.id}`}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={busyId !== null}
              data-testid={`model-option-${model.id}`}
              className={`panel-row clickable ${selected ? 'selected-row' : ''}`}
              onClick={() => void handleSelect(model)}
            >
              <div className="panel-row-main">
                <div className="row-title">{model.name || model.id}</div>
                <div className="row-sub">{metaParts.join(' · ')}</div>
              </div>
              <span className={`radio-check ${selected ? 'on' : ''}`} aria-hidden="true">
                {selected && <Check size={12} strokeWidth={2.5} />}
              </span>
            </button>
          );
        })}
      </div>

      {switchedNotice && (
        <div className="panel-success-inline" data-testid="model-switched-notice">
          {switchedNotice}
        </div>
      )}

      {error && (
        <div className="panel-error-inline" role="alert">
          {error}
        </div>
      )}

      <div className="panel-hint">
        Switching models keeps 100% of your chat history, saved notes, files, and routines.
      </div>
    </div>
  );
}
