import React, { useEffect, useState } from 'react';
import { LANGUAGE_OPTIONS, useI18n } from './i18n';
import { guessVisionFromName, InstalledItem, StoreItem, AppSettings, ProviderConfig, McpServerConfig, PermissionRule, ProviderType, ReasoningMode, UpdateInfo } from '../types';

type SettingsData = AppSettings;

export interface SettingsPanelProps {
  initialSettings: SettingsData | null;
  providerModels: Record<string, Array<{ id: string; contextLength?: number; vision?: boolean }>>;
  storeItems: StoreItem[];
  installedItems?: InstalledItem[];
  providerStatus?: Record<string, { state: 'loading' | 'ok' | 'error'; message: string }>;
  storeUpdates?: Record<string, boolean>;
  storeStatus?: { message: string; error?: boolean };
  updateInfo?: UpdateInfo;
  onMessage: (msg: any) => void;
  onClose: () => void;
}

const generateId = (): string =>
  `provider-${Date.now()}-${Math.floor(Math.random() * 100000)}`;

const generateMcpId = (): string =>
  `mcp-${Date.now()}-${Math.floor(Math.random() * 100000)}`;

const STANDARD_PROVIDER_URLS: Record<string, string> = {
  OpenAI: 'https://api.openai.com/v1',
  Anthropic: 'https://api.anthropic.com/v1',
  OpenRouter: 'https://openrouter.ai/api/v1',
  GoogleGemini: 'https://generativelanguage.googleapis.com/v1beta/openai'
};

const withStandardProviderUrls = (value: SettingsData): SettingsData => ({
  ...value,
  providers: value.providers.map((provider) => ({
    ...provider,
    baseUrl: provider.baseUrl || STANDARD_PROVIDER_URLS[provider.type] || provider.baseUrl
  }))
});

export const SettingsPanel: React.FC<SettingsPanelProps> = ({ initialSettings, providerModels, storeItems, installedItems = [], providerStatus = {}, storeUpdates = {}, storeStatus, updateInfo, onMessage, onClose }) => {
  const { lang, setLang, t } = useI18n();
  const [activeCategory, setActiveCategory] = useState('interface');
  // The About section asks for the update status when it is opened (a recent check is reused by the host).
  useEffect(() => {
    if (activeCategory === 'about') onMessage({ type: 'check-update' });
  }, [activeCategory]);
  const [modelSearch, setModelSearch] = useState('');
  const [openModelProvider, setOpenModelProvider] = useState<string | null>(null);
  const [storeFilter, setStoreFilter] = useState<'all' | 'skill' | 'agent'>('all');
  const [storeSearch, setStoreSearch] = useState('');
  const [settings, setSettings] = useState<SettingsData>(
    initialSettings ? withStandardProviderUrls(initialSettings) : {
      activeProviderId: '',
      providers: [],
      maxIterations: 160,
      maxContextK: 120,
      contextCompactionThreshold: 0.75,
      autoApplyEdits: false,
      timeoutSeconds: 30,
      streamResponses: true
      ,temperature: 0.2
      ,repeatPenalty: 1.1,
      reasoning: 'auto',
      autoApproveTools: false
      ,permissionRules: []
      ,mcpServers: []
    }
  );

  useEffect(() => {
    if (initialSettings) {
      setSettings(withStandardProviderUrls(initialSettings));
    }
  }, [initialSettings]);

  const updateProvider = (id: string, patch: Partial<ProviderConfig>) => {
    setSettings((prev) => ({
      ...prev,
      providers: prev.providers.map((p) => (p.id === id ? { ...p, ...patch } : p))
    }));
  };

  const updateMcpServer = (id: string, patch: Partial<McpServerConfig>) => {
    setSettings((prev) => ({
      ...prev,
      mcpServers: prev.mcpServers.map((s) => (s.id === id ? { ...s, ...patch } : s))
    }));
  };

  const addMcpServer = () => {
    const newServer: McpServerConfig = {
      id: generateMcpId(),
      name: '',
      command: '',
      args: [],
      env: {},
      enabled: true
    };
    setSettings((prev) => ({
      ...prev,
      mcpServers: [...(prev.mcpServers || []), newServer]
    }));
  };

  const removeMcpServer = (id: string) => {
    setSettings((prev) => ({
      ...prev,
      mcpServers: (prev.mcpServers || []).filter((s) => s.id !== id)
    }));
  };

  // When a provider's models arrive, remember every context size the server reported (the selected model shows it at once).
  useEffect(() => {
    setSettings((prev) => {
      let changed = false;
      const providers = prev.providers.map((provider) => {
        const known = (providerModels[provider.id] || []).filter((model) => model.contextLength);
        const missing = known.filter((model) => provider.modelContexts?.[model.id] !== model.contextLength);
        const withVision = (providerModels[provider.id] || []).filter((model) => model.vision !== undefined);
        const visionMissing = withVision.filter((model) => provider.modelVision?.[model.id] !== model.vision);
        if (missing.length === 0 && visionMissing.length === 0) return provider;
        changed = true;
        return {
          ...provider,
          modelContexts: { ...(provider.modelContexts || {}), ...Object.fromEntries(known.map((model) => [model.id, model.contextLength as number])) },
          modelVision: { ...(provider.modelVision || {}), ...Object.fromEntries(withVision.map((model) => [model.id, model.vision as boolean])) }
        };
      });
      return changed ? { ...prev, providers } : prev;
    });
  }, [providerModels]);

  const selectModel = (providerId: string, modelId: string) => {
    const model = (providerModels[providerId] || []).find((entry) => entry.id === modelId);
    setSettings((prev) => ({
      ...prev,
      providers: prev.providers.map((provider) => provider.id === providerId ? {
        ...provider,
        model: modelId,
        modelContexts: model?.contextLength
          ? { ...(provider.modelContexts || {}), [modelId]: model.contextLength }
          : provider.modelContexts
      } : provider)
    }));
  };

  const setActive = (id: string) => {
    setSettings((prev) => ({ ...prev, activeProviderId: id }));
  };

  const addProvider = () => {
    const id = generateId();
    setSettings((prev) => ({
      ...prev,
      activeProviderId: id,
      providers: [
        ...prev.providers,
        { id, name: 'New Provider', type: 'OpenAICompatible', baseUrl: 'http://localhost:11434/v1', model: '', apiKey: '' }
      ]
    }));
  };

  const removeProvider = (id: string) => {
    setSettings((prev) => {
      const remaining = prev.providers.filter((p) => p.id !== id);
      const activeProviderId =
        prev.activeProviderId === id
          ? remaining.length > 0
            ? remaining[0].id
            : ''
          : prev.activeProviderId;
      return { ...prev, providers: remaining, activeProviderId };
    });
  };

  const addPermissionRule = () => {
    setSettings((prev) => ({
      ...prev,
      permissionRules: [...(prev.permissionRules || []), { tool: '', matcher: '', decision: 'ask' as const }]
    }));
  };

  const updatePermissionRule = (index: number, patch: Partial<PermissionRule>) => {
    setSettings((prev) => ({
      ...prev,
      permissionRules: (prev.permissionRules || []).map((rule, i) => (i === index ? { ...rule, ...patch } : rule))
    }));
  };

  const removePermissionRule = (index: number) => {
    setSettings((prev) => ({
      ...prev,
      permissionRules: (prev.permissionRules || []).filter((_, i) => i !== index)
    }));
  };

  const applySettings = () => {
    onMessage({ type: 'settings-change', settings });
    onClose();
  };

  return (
    <div className="settings-panel">
      <div className="settings-title">
        <span>{t('settings.title')}</span>
        <button onClick={onClose} className="settings-button">
          {t('settings.close')}
        </button>
      </div>

      <nav className="settings-category-nav" aria-label={t('settings.categories')}>
        {[['interface', t('settings.interface')], ['providers', t('settings.providers')], ['permissions', t('settings.permissions')], ['mcp', t('settings.mcp')], ['runtime', t('settings.runtime')], ['store', t('settings.store')], ['about', t('settings.about')]].map(([category, label]) => (
          <button
            type="button"
            key={category}
            className={`settings-category-tab${activeCategory === category ? ' settings-category-tab-active' : ''}`}
            aria-pressed={activeCategory === category}
            onClick={() => setActiveCategory(category)}
          >
            {label}
          </button>
        ))}
      </nav>

      <section className="settings-category settings-category-interface" data-active={activeCategory === 'interface'}>
        <div className="settings-category-heading">
          <span className="settings-category-index">01</span>
          <div><strong>Interface</strong><small>{t('settings.interfaceHint')}</small></div>
        </div>
        <label className="settings-label">
          {t('settings.language')}
          <select className="settings-field" value={lang} onChange={(event) => setLang(event.target.value as typeof lang)}>
            {LANGUAGE_OPTIONS.map((option) => <option key={option.code} value={option.code}>{option.label}</option>)}
          </select>
        </label>
      </section>

      <section className="settings-category settings-category-store" data-active={activeCategory === 'store'}>
        <div className="settings-category-heading">
          <span className="settings-category-index">06</span>
          <div><strong>{t('settings.storeTitle')}</strong><small>{t('settings.storeHint')}</small></div>
        </div>
        <div className="store-toolbar">
          <form className="store-search" onSubmit={(event) => { event.preventDefault(); onMessage({ type: 'search-store', query: storeSearch }); }}>
            <input className="settings-field" value={storeSearch} onChange={(event) => setStoreSearch(event.target.value)} placeholder={t('settings.searchOnlineSkills')} aria-label={t('settings.searchOnlineSkills')} />
            <button type="submit" className="settings-button" disabled={storeSearch.trim().length < 2}>{t('settings.search')}</button>
          </form>
          {(['all', 'skill', 'agent'] as const).map((filter) => <button type="button" key={filter} className={`settings-button${storeFilter === filter ? ' settings-button-active' : ''}`} onClick={() => setStoreFilter(filter)}>{filter === 'all' ? t('settings.all') : filter === 'skill' ? t('settings.skills') : t('settings.agents')}</button>)}
          <button type="button" className="settings-button" onClick={() => onMessage({ type: 'refresh-store' })}>{t('settings.refresh')}</button>
          <button type="button" className="settings-button" onClick={() => onMessage({ type: 'open-agent-folder' })}>{t('settings.openFolder')}</button>
        </div>
        <div className="store-local">
          <div className="store-local-copy">
            <strong>{t('store.localTitle')}</strong>
            <small>{t('store.localHint')}</small>
          </div>
          <div className="store-local-actions">
            <button type="button" className="settings-button settings-button-active" onClick={() => onMessage({ type: 'install-local', pick: 'folder' })}>{t('store.fromFolder')}</button>
            <button type="button" className="settings-button" onClick={() => onMessage({ type: 'install-local', pick: 'file' })}>{t('store.fromFile')}</button>
          </div>
        </div>
        {storeStatus && <div className={`store-status${storeStatus.error ? ' store-status-error' : ''}`} role="status">{storeStatus.message}</div>}
        {installedItems.length > 0 && <div className="store-installed">
          <strong className="store-section-title">{t('store.installedTitle', { count: installedItems.length })}</strong>
          {installedItems.filter((item) => storeFilter === 'all' || item.kind === storeFilter).map((item) => (
            <article className="store-card" key={item.path}>
              <div className="store-card-copy">
                <span className="store-kind">{item.kind} · {item.scope === 'project' ? t('store.scopeProject') : t('store.scopeUser')}</span>
                <strong>{item.name}</strong>
                {item.description && <small>{item.description}</small>}
                <small className="settings-path" title={item.path}>{item.path}</small>
              </div>
              <div className="store-card-actions">
                <button type="button" className="settings-button settings-button-danger" onClick={() => onMessage({ type: 'remove-installed', path: item.path })}>{t('settings.uninstall')}</button>
              </div>
            </article>
          ))}
        </div>}
        <strong className="store-section-title">{t('store.catalogTitle')}</strong>
        <div className="store-list">
          {storeItems.filter((item) => storeFilter === 'all' || item.kind === storeFilter).map((item) => (
            <article className="store-card" key={item.id}>
              <div className="store-card-copy"><span className="store-kind">{item.kind} · {item.source === 'skills.sh' ? 'skills.sh' : 'local'}</span><strong>{item.name}</strong><small>{item.description}</small></div>
              <div className="store-card-actions">
                {item.source === 'skills.sh' && item.installed && <button type="button" className="settings-button" onClick={() => onMessage({ type: 'check-store-update', id: item.id })}>{t('settings.checkUpdates')}</button>}
                {item.source === 'skills.sh' && storeUpdates[item.id] && <button type="button" className="settings-button" onClick={() => onMessage({ type: 'update-store-item', id: item.id })}>{t('settings.update')}</button>}
                {(item.source !== 'skills.sh' || !item.installed) && <button type="button" className="settings-button" onClick={() => onMessage({ type: 'install-store-item', id: item.id })}>{t('settings.install')}</button>}
                {item.installed && <><span className="store-installed-badge">{t('settings.installed')}</span><button type="button" className="settings-button settings-button-danger" onClick={() => onMessage({ type: 'uninstall-store-item', id: item.id })}>{t('settings.uninstall')}</button></>}
              </div>
            </article>
          ))}
          {storeItems.length === 0 && <small className="settings-empty">{t('settings.noStoreItems')}</small>}
        </div>
      </section>

      {/* Provider list */}
      <section className="settings-category settings-category-providers" data-active={activeCategory === 'providers'}>
        <div className="settings-category-heading">
          <span className="settings-category-index">02</span>
          <div><strong>Providers</strong><small>{t('settings.providersHint')}</small></div>
        </div>
        <div className="provider-list">
        {settings.providers.map((provider, index) => (
          <div
            key={provider.id}
            className="provider-card"
          >
            <div className="provider-heading">
              <span>
                {t('settings.provider', { index: index + 1 })}
                {settings.activeProviderId === provider.id && (
                  <span className="active-badge">● {t('settings.active')}</span>
                )}
              </span>
              <div className="provider-actions">
                <button
                  onClick={() => setActive(provider.id)}
                  className="settings-button"
                  title={t('settings.useTitle')}
                >
                  {t('settings.use')}
                </button>
                <button
                  onClick={() => removeProvider(provider.id)}
                  className="settings-button"
                  title={t('settings.removeTitle')}
                >
                  {t('settings.remove')}
                </button>
              </div>
            </div>
            <label className="settings-label">
              {t('settings.name')}
              <input
                type="text"
                className="settings-field"
                value={provider.name}
                onChange={(e) => updateProvider(provider.id, { name: e.target.value })}
              />
            </label>

            <label className="settings-label">
              {t('settings.type')}
              <select
                className="settings-field"
                value={provider.type}
                onChange={(e) => {
                  const type = e.target.value as ProviderType;
                  updateProvider(provider.id, {
                    type,
                    ...(STANDARD_PROVIDER_URLS[type] ? { baseUrl: STANDARD_PROVIDER_URLS[type] } : {})
                  });
                }}
              >
                <option value="OpenAICompatible">OpenAI Compatible</option>
                <option value="OpenAI">OpenAI</option>
                <option value="Anthropic">Anthropic</option>
                <option value="OpenRouter">OpenRouter</option>
                <option value="GoogleGemini">Google Gemini</option>
              </select>
            </label>

            <label className="settings-label">
              {t('settings.baseUrl')}
              <input
                type="text"
                className="settings-field"
                value={provider.baseUrl}
                onChange={(e) => updateProvider(provider.id, { baseUrl: e.target.value })}
              />
            </label>

            <label className="text-xs block">
              {t('settings.apiKey')}
              <input
                type="password"
                className="settings-field"
                value={provider.apiKey}
                onChange={(e) => updateProvider(provider.id, { apiKey: e.target.value })}
              />
            </label>

            <label className="text-xs block">
              {t('settings.model')} {provider.modelContexts?.[provider.model] && <span className="setting-value">{t('settings.contextK', { k: Math.round(provider.modelContexts[provider.model] / 1000) })}</span>}
              <div className="model-picker">
                <input type="text" className="settings-field" list={`models-${provider.id}`} value={provider.model} onChange={(e) => selectModel(provider.id, e.target.value)} />
                <datalist id={`models-${provider.id}`}>
                  {(providerModels[provider.id] || []).map((model) => <option key={model.id} value={model.id} label={model.contextLength ? `${Math.round(model.contextLength / 1000)}K context` : undefined} />)}
                </datalist>
                <button type="button" className="settings-button" disabled={!provider.baseUrl.trim() || providerStatus[provider.id]?.state === 'loading'} onClick={() => { setOpenModelProvider(provider.id); setModelSearch(''); onMessage({ type: 'list-provider-models', provider }); }} title={provider.baseUrl.trim() ? t('settings.loadModelsTitle') : t('settings.enterBaseUrl')}>{t('settings.loadModels')}</button>
              </div>
              {openModelProvider === provider.id && (providerModels[provider.id] || []).length > 0 && <div className="model-list" aria-label={t('settings.availableModels')}>
                <input className="model-search" type="search" value={modelSearch} onChange={(event) => setModelSearch(event.target.value)} placeholder={t('settings.searchModels')} aria-label={t('settings.searchModelsAria')} />
                {providerModels[provider.id].filter((model) => model.id.toLowerCase().includes(modelSearch.trim().toLowerCase())).map((model) => <button type="button" className={`model-option ${provider.model === model.id ? 'model-option-active' : ''}`} key={model.id} onClick={() => { selectModel(provider.id, model.id); setOpenModelProvider(null); }}>
                  <span>{model.id}</span>
                  {model.vision && <small className="model-vision">{t('settings.images')}</small>}
                  {model.contextLength ? <small>{t('settings.contextK', { k: Math.round(model.contextLength / 1000) })}</small> : <small>{t('settings.contextUnknown')}</small>}
                </button>)}
                {providerModels[provider.id].filter((model) => model.id.toLowerCase().includes(modelSearch.trim().toLowerCase())).length === 0 && <span className="model-empty">{t('settings.noMatchingModels')}</span>}
              </div>}
            </label>

            {provider.model.trim() && <label className="text-xs flex items-center space-x-2 cursor-pointer" title={t('settings.acceptsImagesTitle')}>
              <input
                type="checkbox"
                checked={provider.modelVision?.[provider.model] ?? guessVisionFromName(provider.model) ?? false}
                onChange={(e) => updateProvider(provider.id, { modelVision: { ...(provider.modelVision || {}), [provider.model]: e.target.checked } })}
              />
              <span>{t('settings.acceptsImages')}</span>
              <small className="setting-hint">{provider.modelVision?.[provider.model] !== undefined ? t('settings.visionSet') : guessVisionFromName(provider.model) ? t('settings.visionGuessed') : t('settings.visionUnknown')}</small>
            </label>}

            <div className="provider-footer">
              {providerStatus[provider.id] && <span className={`provider-status provider-status-${providerStatus[provider.id].state}`} role="status">
                <i aria-hidden="true" />{providerStatus[provider.id].message}
              </span>}
              <button
                onClick={() => onMessage({ type: 'test-provider', provider })}
                className="settings-button"
                disabled={!provider.baseUrl.trim() || providerStatus[provider.id]?.state === 'loading'}
              >
                {t('settings.testConnection')}
              </button>
            </div>
          </div>
        ))}
        </div>

        {/* Add provider */}
        <button
          onClick={addProvider}
          className="add-provider"
        >
          {t('settings.addProvider')}
        </button>
      </section>

      {/* Permission rules */}
      <section className="settings-category settings-category-permissions" data-active={activeCategory === 'permissions'}>
        <div className="settings-category-heading">
          <span className="settings-category-index">03</span>
          <div><strong>{t('settings.permissionRules')}</strong><small>{t('settings.permissionsHint')}</small></div>
        </div>
        <div className="settings-section-action">
          <div>
            <strong>{t('settings.permissionRules')}</strong>
            <small dangerouslySetInnerHTML={{ __html: t('settings.permissionRulesHint') }} />
          </div>
          <button type="button" className="settings-button" onClick={addPermissionRule}>
            {t('settings.addRule')}
          </button>
        </div>

        <div className="provider-list">
          {(settings.permissionRules || []).map((rule, index) => (
            <div key={index} className="provider-card">
              <label className="text-xs block">
                {t('settings.tool')}
                <input
                  type="text"
                  className="settings-field"
                  placeholder="run_terminal"
                  value={rule.tool}
                  onChange={(e) => updatePermissionRule(index, { tool: e.target.value })}
                />
              </label>

              <label className="text-xs block">
                {t('settings.pattern')}
                <input
                  type="text"
                  className="settings-field"
                  placeholder="npm test* or /^https?:/"
                  value={rule.matcher || ''}
                  onChange={(e) => updatePermissionRule(index, { matcher: e.target.value })}
                />
              </label>

              <div className="provider-actions">
                <select
                  className="settings-field"
                  value={rule.decision}
                  onChange={(e) =>
                    updatePermissionRule(index, { decision: e.target.value as PermissionRule['decision'] })
                  }
                >
                  <option value="ask">{t('settings.ask')}</option>
                  <option value="allow">{t('settings.allow')}</option>
                  <option value="deny">{t('settings.deny')}</option>
                </select>
                <button
                  onClick={() => removePermissionRule(index)}
                  className="settings-button"
                  title={t('settings.removeRuleTitle')}
                >
                  {t('settings.remove')}
                </button>
              </div>
            </div>
          ))}

          {(settings.permissionRules || []).length === 0 && (
            <small className="settings-empty">{t('settings.noPermissionRules')}</small>
          )}
        </div>
      </section>

      {/* MCP Servers */}
      <section className="settings-category settings-category-mcp" data-active={activeCategory === 'mcp'}>
        <div className="settings-category-heading">
          <span className="settings-category-index">04</span>
          <div><strong>{t('settings.mcpServers')}</strong><small>{t('settings.mcpHint')}</small></div>
        </div>
        <div className="settings-section-action">
          <div>
            <strong>{t('settings.mcpServers')}</strong>
            <small>{t('settings.mcpServersHint')}</small>
          </div>
          <button
            type="button"
            className="settings-button"
            title="Add a new MCP server"
            onClick={addMcpServer}
          >
            {t('settings.addServer')}
          </button>
        </div>

        {(settings.mcpServers || []).map((server) => (
          <div key={server.id} className="provider-row">
            <div className="provider-actions">
              <input
                type="text"
                className="settings-field"
                placeholder="Name"
                value={server.name}
                onChange={(e) => updateMcpServer(server.id, { name: e.target.value })}
              />
              <input
                type="text"
                className="settings-field"
                placeholder="Command"
                value={server.command}
                onChange={(e) => updateMcpServer(server.id, { command: e.target.value })}
              />
              <input
                type="text"
                className="settings-field"
                placeholder="Args (comma-separated)"
                value={(server.args || []).join(', ')}
                onChange={(e) =>
                  updateMcpServer(server.id, {
                    args: e.target.value.trim()
                      ? e.target.value.split(',').map((a) => a.trim()).filter(Boolean)
                      : []
                  })
                }
              />
              <input
                type="text"
                className="settings-field"
                placeholder="Env (KEY=VALUE, comma-separated)"
                value={
                  Object.entries(server.env || {})
                    .map(([k, v]) => `${k}=${v}`)
                    .join(', ')
                }
                onChange={(e) => {
                  const text = e.target.value.trim();
                  const env: Record<string, string> = {};
                  if (text) {
                    for (const part of text.split(',')) {
                      const eq = part.indexOf('=');
                      if (eq > 0) {
                        env[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
                      }
                    }
                  }
                  updateMcpServer(server.id, { env });
                }}
              />
              <select
                className="settings-field"
                title={t('settings.mcpExposureHint')}
                value={server.exposure || 'auto'}
                onChange={(e) => updateMcpServer(server.id, { exposure: e.target.value as McpServerConfig['exposure'] })}
              >
                <option value="auto">{t('settings.mcpExposureAuto')}</option>
                <option value="direct">{t('settings.mcpExposureDirect')}</option>
                <option value="deferred">{t('settings.mcpExposureDeferred')}</option>
              </select>
              <label className="text-xs flex items-center space-x-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={server.enabled}
                  onChange={(e) => updateMcpServer(server.id, { enabled: e.target.checked })}
                />
                {t('settings.enabled')}
              </label>
              <button
                type="button"
                className="settings-button"
                title={t('settings.removeServerTitle')}
                onClick={() => removeMcpServer(server.id)}
              >
                {t('settings.remove')}
              </button>
            </div>
          </div>
        ))}

        {(settings.mcpServers || []).length === 0 && (
          <small className="settings-empty">{t('settings.noMcpServers')}</small>
        )}
      </section>

      {/* Global settings */}
      <section className="settings-category settings-category-about" data-active={activeCategory === 'about'}>
        <div className="settings-category-heading">
          <span className="settings-category-index">07</span>
          <div><strong>{t('settings.aboutTitle')}</strong><small>{t('settings.aboutHint')}</small></div>
        </div>
        <div className="about-version">
          <span>{t('about.version')}</span>
          <strong>{updateInfo?.current ?? '…'}</strong>
        </div>
        {updateInfo?.checking && <p className="settings-hint">{t('about.checking')}</p>}
        {updateInfo?.error && <p className="about-error">{updateInfo.error}</p>}
        {updateInfo?.available && updateInfo.latest ? (
          <div className="about-update">
            <strong>{t('about.newVersion', { version: updateInfo.latest.version })}</strong>
            {updateInfo.latest.prerelease && <span className="about-badge">{t('about.prerelease')}</span>}
            {updateInfo.latest.notes && <pre className="about-notes">{updateInfo.latest.notes}</pre>}
          </div>
        ) : updateInfo && !updateInfo.checking && !updateInfo.error && updateInfo.checkedAt ? (
          <p className="settings-hint">{t('about.upToDate')}</p>
        ) : null}
        {updateInfo?.installMessage && <p className="about-message">{updateInfo.installMessage}</p>}
        <div className="settings-section-action about-actions">
          <button type="button" className="settings-button" disabled={updateInfo?.checking} onClick={() => onMessage({ type: 'check-update', force: true })}>{t('about.check')}</button>
          {updateInfo?.available && updateInfo.canInstall && (
            <button type="button" className="settings-button settings-button-primary" disabled={updateInfo.installing} onClick={() => onMessage({ type: 'install-update' })}>
              {updateInfo.installing ? t('about.installing') : t('about.install')}
            </button>
          )}
          <a className="settings-button" href={updateInfo?.releasesUrl || 'https://github.com/dumitruiuga/arzeno/releases'} target="_blank" rel="noreferrer">{t('about.releases')}</a>
        </div>
        {updateInfo && !updateInfo.canInstall && updateInfo.installHint && <p className="settings-hint">{updateInfo.installHint}</p>}
      </section>

      <section className="settings-category settings-category-runtime" data-active={activeCategory === 'runtime'}>
        <div className="settings-category-heading">
          <span className="settings-category-index">05</span>
          <div><strong>{t('settings.runtimeTitle')}</strong><small>{t('settings.runtimeHint')}</small></div>
        </div>
        <div className="settings-section-action">
          <div>
            <strong>{t('settings.customAgents')}</strong>
            <small>{t('settings.customAgentsHint')}</small>
          </div>
          <button
            type="button"
            className="settings-button"
            title="Open the .arzeno folder"
            onClick={() => onMessage({ type: 'open-agent-folder' })}
          >
            {t('settings.openFolder')}
          </button>
        </div>

        <label className="text-xs block">
          {t('settings.maxIterations')}
          <input
            type="number"
            className="settings-field"
            min="1"
            max="160"
            value={settings.maxIterations}
            onChange={(e) =>
              setSettings((prev) => ({
                ...prev,
                maxIterations: Math.min(160, Math.max(1, parseInt(e.target.value, 10) || 160))
              }))
            }
          />
        </label>

        <label className="text-xs block">
          {t('settings.fallbackContext')}
          <input
            type="number"
            className="settings-field"
            min="4"
            max="2000"
            value={settings.maxContextK}
            onChange={(e) =>
              setSettings((prev) => ({
                ...prev,
                maxContextK: Math.min(2000, Math.max(4, parseInt(e.target.value, 10) || 120))
              }))
            }
          />
        </label>

        <label className="text-xs block">
          {t('settings.compactContext')}
          <input
            type="number"
            className="settings-field"
            min="50"
            max="95"
            value={Math.round(settings.contextCompactionThreshold * 100)}
            onChange={(e) =>
              setSettings((prev) => ({
                ...prev,
                contextCompactionThreshold: Math.min(0.95, Math.max(0.5, (parseInt(e.target.value, 10) || 75) / 100))
              }))
            }
          />
        </label>

        <label className="text-xs block">
          {t('settings.timeout')}
          <input
            type="number"
            className="settings-field"
            value={settings.timeoutSeconds}
            onChange={(e) =>
              setSettings((prev) => ({
                ...prev,
                timeoutSeconds: parseInt(e.target.value, 10) || 30
              }))
            }
          />
        </label>

        <label className="text-xs block">
          {t('settings.temperature')} <span className="setting-value">{settings.temperature.toFixed(2)}</span>
          <input
            type="range"
            min="0"
            max="2"
            step="0.05"
            value={settings.temperature}
            onChange={(e) => setSettings((prev) => ({ ...prev, temperature: Number(e.target.value) }))}
          />
        </label>

        <label className="text-xs block">
          {t('settings.repeatPenalty')} <span className="setting-value">{settings.repeatPenalty.toFixed(2)}</span>
          <input
            type="range"
            min="0.8"
            max="2"
            step="0.05"
            value={settings.repeatPenalty}
            onChange={(e) => setSettings((prev) => ({ ...prev, repeatPenalty: Number(e.target.value) }))}
          />
        </label>

        <label className="text-xs block">
          {t('settings.reasoning')}
          <select
            className="settings-field"
            value={settings.reasoning || 'auto'}
            onChange={(e) => setSettings((prev) => ({ ...prev, reasoning: e.target.value as ReasoningMode }))}
          >
            <option value="auto">{t('settings.reasoningAuto')}</option>
            <option value="off">{t('settings.reasoningOff')}</option>
            <option value="low">{t('settings.reasoningLow')}</option>
            <option value="medium">{t('settings.reasoningMedium')}</option>
            <option value="high">{t('settings.reasoningHigh')}</option>
            <option value="xhigh">{t('settings.reasoningXhigh')}</option>
          </select>
          <small className="setting-hint setting-hint-block">{t('settings.reasoningHint')} {t('settings.reasoningNote')}</small>
        </label>

        <label className="text-xs flex items-center space-x-2 cursor-pointer">
          <input
            type="checkbox"
            className="bg-[#171717]"
            checked={settings.autoApplyEdits}
            onChange={(e) =>
              setSettings((prev) => ({ ...prev, autoApplyEdits: e.target.checked }))
            }
          />
          {t('settings.autoApplyEdits')}
        </label>

        <label className="text-xs flex items-center space-x-2 cursor-pointer">
          <input
            type="checkbox"
            checked={settings.streamResponses}
            onChange={(e) =>
              setSettings((prev) => ({ ...prev, streamResponses: e.target.checked }))
            }
          />
          {t('settings.streamResponses')}
        </label>

      </section>

      {/* Save */}
      <button
        onClick={applySettings}
        className="save-settings"
      >
        {t('settings.saveSettings')}
      </button>
    </div>
  );
};