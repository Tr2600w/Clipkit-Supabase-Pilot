(function (global) {
  'use strict';

  const CONFIG_KEY = 'ck_supabase_config';
  const BATCH_SIZE = 100;
  const READ_BATCH_SIZE = 1000;
  const LEGACY_TIMESTAMP = '1970-01-01T00:00:00.000Z';
  const VERSIONED_TABLES = new Set(['projects', 'platforms', 'publications', 'publication_rates', 'news_entries']);
  const BUSINESS_STORES = ['projects', 'entries', 'media', 'platforms', 'auditEvents'];
  const BLOCKING_INTEGRITY_CODES = new Set([
    'MIGRATION_ACTIVE',
    'MISSING_ASSET_REFERENCE',
    'STAGED_ASSET_REFERENCE',
    'BAD_CHECKSUM_METADATA',
    'AUDIT_REVISION_CHAIN'
  ]);

  function clone(value) {
    if (value == null) return value;
    if (typeof global.structuredClone === 'function') return global.structuredClone(value);
    return JSON.parse(JSON.stringify(value));
  }

  function storageOrMemory(candidate) {
    if (candidate) return candidate;
    try {
      const storage = global.localStorage;
      storage.getItem(CONFIG_KEY);
      return storage;
    } catch {
      const values = new Map();
      return {
        getItem: key => values.has(key) ? values.get(key) : null,
        setItem: (key, value) => values.set(key, String(value)),
        removeItem: key => values.delete(key)
      };
    }
  }

  function readConfig(storage) {
    try {
      const parsed = JSON.parse(storage.getItem(CONFIG_KEY) || '{}');
      return {
        url: String(parsed.url || '').trim().replace(/\/$/, ''),
        publishableKey: String(parsed.publishableKey || '').trim(),
        workspaceId: String(parsed.workspaceId || '').trim(),
        workspaceName: String(parsed.workspaceName || 'ClipKit').trim() || 'ClipKit',
        migratedAt: parsed.migratedAt || null,
        enabled: parsed.enabled === true
      };
    } catch {
      return {url: '', publishableKey: '', workspaceId: '', workspaceName: 'ClipKit', enabled: false};
    }
  }

  function validateConfig(input) {
    const config = Object.assign({}, input || {});
    let url;
    try { url = new URL(String(config.url || '')); } catch { throw new Error('Supabase Project URL ไม่ถูกต้อง'); }
    if (url.protocol !== 'https:' || !/\.supabase\.(co|net)$/i.test(url.hostname)) {
      throw new Error('Supabase Project URL ต้องเป็น HTTPS ของ supabase.co หรือ supabase.net');
    }
    const key = String(config.publishableKey || '').trim();
    if (!key.startsWith('sb_publishable_')) {
      throw new Error('ใช้เฉพาะ Publishable Key ที่ขึ้นต้นด้วย sb_publishable_');
    }
    return {
      url: url.href.replace(/\/$/, ''),
      publishableKey: key,
      workspaceId: String(config.workspaceId || '').trim(),
      workspaceName: String(config.workspaceName || 'ClipKit').trim() || 'ClipKit',
      migratedAt: config.migratedAt || null,
      enabled: config.enabled !== false
    };
  }

  function normalizedName(value) {
    return String(value || '').trim().toLocaleLowerCase('th-TH').replace(/\s+/g, ' ');
  }

  function platformIdForName(platforms, value) {
    const wanted = normalizedName(value || 'Website');
    const found = (platforms || []).find(row => normalizedName(row.name || row.id) === wanted
      || (row.aliases || []).some(alias => normalizedName(alias) === wanted));
    return found ? String(found.id) : wanted.replace(/[^a-z0-9ก-๙]+/g, '-').replace(/^-|-$/g, '') || 'website';
  }

  function iso(value) {
    const date = value ? new Date(value) : new Date(LEGACY_TIMESTAMP);
    return Number.isNaN(date.getTime()) ? LEGACY_TIMESTAMP : date.toISOString();
  }

  function version(record) {
    return Math.max(1, Number(record && record.recordVersion) || 1);
  }

  function collectLocalSnapshot(adapter) {
    const source = adapter || global.ClipKitLegacyAdapter;
    if (!source || typeof source.getRecords !== 'function') throw new Error('ClipKit local repository is unavailable');
    return {
      projects: source.getRecords('projects'),
      entries: source.getRecords('entries'),
      media: source.getRecords('media'),
      platforms: source.getRecords('platforms'),
      auditEvents: source.getRecords('auditEvents')
    };
  }

  async function collectPersistedSnapshot(adapter, db) {
    const snapshot = collectLocalSnapshot(adapter);
    const database = db || global.ClipKitDB;
    if (!database) throw new Error('ClipKit local database is unavailable');
    snapshot.auditEvents = await database.run('auditEvents', 'readonly', transaction =>
      database.request(transaction.objectStore('auditEvents').getAll()));
    return snapshot;
  }

  function catalogRecordId(value) {
    const text = String(value || '');
    let first = 2166136261;
    let second = 2246822507;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      first = Math.imul(first ^ code, 16777619);
      second = Math.imul(second ^ code, 3266489917);
    }
    return `catalog-${(first >>> 0).toString(16).padStart(8, '0')}-${(second >>> 0).toString(16).padStart(8, '0')}`;
  }

  function includeCatalogInSnapshot(snapshot, catalog, catalogPlatforms) {
    const result = clone(snapshot || {}) || {};
    const media = clone(result.media || []);
    const platforms = clone(result.platforms || []);
    const mediaKeys = new Set();
    const platformMap = new Map();

    for (const record of media) {
      const publication = record.publication || record.name;
      if (!publication) continue;
      mediaKeys.add(`${normalizedName(publication)}\u0000${normalizedName(record.platform || 'Website')}`);
    }
    for (const record of catalog || []) {
      const publication = String(record.publication || record.pub || record.name || '').trim();
      const platform = String(record.platform || 'Website').trim() || 'Website';
      const prValue = Number(record.prValue == null ? record.value : record.prValue);
      if (!publication || !Number.isFinite(prValue)) continue;
      const key = `${normalizedName(publication)}\u0000${normalizedName(platform)}`;
      if (mediaKeys.has(key)) continue;
      mediaKeys.add(key);
      media.push({
        id: record.id || catalogRecordId(key),
        publication,
        platform,
        prValue,
        source: record.source || record._src || 'builtin',
        recordVersion: version(record),
        createdAt: iso(record.createdAt),
        updatedAt: iso(record.updatedAt),
        deletedAt: record.deletedAt || null
      });
    }

    for (const record of catalogPlatforms || []) platformMap.set(String(record.id), clone(record));
    for (const record of platforms) platformMap.set(String(record.id), record);
    result.media = media;
    result.platforms = Array.from(platformMap.values());
    return result;
  }

  function buildCloudRows(snapshot, workspaceId) {
    if (!workspaceId) throw new Error('workspaceId is required');
    const input = snapshot || {};
    const projects = input.projects || [];
    const entries = input.entries || [];
    const media = (input.media || []).filter(row => !row.redirectToMediaId);
    const platforms = input.platforms || [];
    const auditEvents = input.auditEvents || [];
    const publicationGroups = new Map();
    const mediaToPublication = new Map();

    for (const record of media) {
      const name = String(record.publication || record.name || '').trim();
      if (!name) continue;
      const key = normalizedName(name);
      if (!publicationGroups.has(key)) publicationGroups.set(key, []);
      publicationGroups.get(key).push(record);
    }

    const publications = [];
    for (const [nameKey, records] of publicationGroups) {
      records.sort((a, b) => String(a.id).localeCompare(String(b.id)));
      const representative = records[0];
      const publicationId = String(representative.id);
      records.forEach(record => mediaToPublication.set(String(record.id), publicationId));
      publications.push({
        workspace_id: workspaceId,
        id: publicationId,
        name: String(representative.publication || representative.name || '').trim(),
        normalized_name: nameKey,
        source: String(representative.source || 'custom'),
        payload: clone(representative),
        record_version: Math.max(...records.map(version)),
        created_at: iso(representative.createdAt),
        updated_at: iso(records.map(row => row.updatedAt).sort().at(-1) || representative.updatedAt),
        deleted_at: records.every(row => row.deletedAt != null) ? (representative.deletedAt || null) : null
      });
    }

    const platformRows = platforms.map(record => ({
      workspace_id: workspaceId,
      id: String(record.id),
      name: String(record.name || record.id),
      db_code: String(record.dbCode || ''),
      file_code: String(record.fileCode || ''),
      aliases: clone(record.aliases || []),
      builtin: record.builtin === true,
      active: record.active !== false,
      payload: clone(record),
      record_version: version(record),
      created_at: iso(record.createdAt),
      updated_at: iso(record.updatedAt),
      deleted_at: record.deletedAt || null
    }));

    const knownPlatformIds = new Set(platformRows.map(row => row.id));
    const ensurePlatform = value => {
      const id = platformIdForName(platforms, value);
      if (!knownPlatformIds.has(id)) {
        knownPlatformIds.add(id);
        const now = LEGACY_TIMESTAMP;
        platformRows.push({workspace_id: workspaceId, id, name: String(value || 'Website'), db_code: '', file_code: '', aliases: [], builtin: false, active: true, payload: {id, name: String(value || 'Website')}, record_version: 1, created_at: now, updated_at: now, deleted_at: null});
      }
      return id;
    };

    const rates = [];
    for (const record of media) {
      const publicationId = mediaToPublication.get(String(record.id));
      const value = Number(record.prValue);
      if (!publicationId || !Number.isFinite(value)) continue;
      const platformId = ensurePlatform(record.platform || 'Website');
      rates.push({
        workspace_id: workspaceId,
        id: `${publicationId}:${platformId}`,
        publication_id: publicationId,
        platform_id: platformId,
        pr_value: Math.round(value),
        currency: 'THB',
        payload: clone(record),
        record_version: version(record),
        created_at: iso(record.createdAt),
        updated_at: iso(record.updatedAt),
        deleted_at: record.deletedAt || null
      });
    }

    const publicationById = new Map(publications.map(row => [row.id, row]));
    for (const entry of entries) {
      const originalId = String(entry.publicationId || '');
      if (mediaToPublication.has(originalId)) continue;
      const display = String(entry.publicationDisplayOverride || originalId || 'Unknown publication').trim();
      const key = normalizedName(display);
      let existing = publications.find(row => row.normalized_name === key);
      if (!existing) {
        const id = originalId || `publication-${key.replace(/[^a-z0-9ก-๙]+/g, '-')}`;
        existing = {workspace_id: workspaceId, id, name: display, normalized_name: key, source: 'entry-snapshot', payload: {id, publication: display, name: display, source: 'entry-snapshot', recordVersion: 1}, record_version: 1, created_at: iso(entry.createdAt), updated_at: iso(entry.updatedAt), deleted_at: null};
        publications.push(existing);
        publicationById.set(id, existing);
      }
      mediaToPublication.set(originalId, existing.id);
    }

    const projectRows = projects.map(record => ({
      workspace_id: workspaceId,
      id: String(record.id),
      name: String(record.name || 'Untitled'),
      client_name: String(record.clientName || record.name || ''),
      settings: clone(record.settings || {}),
      payload: clone(record),
      record_version: version(record),
      created_at: iso(record.createdAt),
      updated_at: iso(record.updatedAt),
      deleted_at: record.deletedAt || null
    }));

    const entryRows = entries.map(record => {
      const publicationId = mediaToPublication.get(String(record.publicationId || '')) || String(record.publicationId || '');
      const publication = publicationById.get(publicationId) || publications.find(row => row.id === publicationId);
      return {
        workspace_id: workspaceId,
        id: String(record.id),
        project_id: String(record.projectId),
        publication_id: publicationId,
        publication_name_snapshot: String(record.publicationDisplayOverride || (publication && publication.name) || ''),
        platform_id: ensurePlatform(record.platformId || 'Website'),
        published_date: String(record.publishedDate),
        url_original: String(record.urlOriginal || ''),
        url_canonical: String(record.urlCanonical || ''),
        url_display: String(record.urlDisplay || ''),
        url_fingerprint: String(record.urlFingerprint || ''),
        platform_content_id: String(record.platformContentId || ''),
        pr_value_snapshot: record.prValueSnapshot == null ? null : Math.round(Number(record.prValueSnapshot)),
        pr_source: String(record.prSource || 'user'),
        workflow_status: String(record.workflowStatus || 'draft'),
        local_file_manifest: {captureCount: Number(record.captureCount) || 0, logoLockAssetId: record.logoLockAssetId || null, availableOnThisDevice: true},
        payload: clone(Object.assign({}, record, {publicationId})),
        record_version: version(record),
        created_at: iso(record.createdAt),
        updated_at: iso(record.updatedAt),
        deleted_at: record.deletedAt || null
      };
    });

    const auditRows = auditEvents.map(record => ({
      workspace_id: workspaceId,
      id: String(record.id),
      entity_type: String(record.entityType || ''),
      entity_id: record.entityId == null ? null : String(record.entityId),
      action: String(record.action || ''),
      source: String(record.source || ''),
      before_value: clone(record.before == null ? null : record.before),
      after_value: clone(record.after == null ? null : record.after),
      revision: record.revision == null ? null : Number(record.revision),
      created_at: iso(record.createdAt)
    }));

    return {projects: projectRows, platforms: platformRows, publications, publication_rates: rates, news_entries: entryRows, audit_events: auditRows};
  }

  function createController(options) {
    const injected = options || {};
    const storage = storageOrMemory(injected.storage);
    const listeners = new Set();
    const state = {
      config: readConfig(storage),
      client: null,
      session: null,
      workspaceId: '',
      status: 'disabled',
      message: 'Cloud ยังไม่เปิดใช้',
      lastSyncedAt: null,
      syncError: null,
      pendingCount: 0,
      pendingEntityIds: [],
      conflict: null
    };

    function publicState() {
      return {
        config: Object.assign({}, state.config, {publishableKey: state.config.publishableKey ? 'configured' : ''}),
        session: state.session ? {user: {id: state.session.user && state.session.user.id, email: state.session.user && state.session.user.email}} : null,
        workspaceId: state.workspaceId,
        status: state.status,
        message: state.message,
        lastSyncedAt: state.lastSyncedAt,
        syncError: state.syncError,
        pendingCount: state.pendingCount,
        pendingEntityIds: state.pendingEntityIds.slice(),
        conflict: state.conflict ? Object.assign({}, state.conflict) : null
      };
    }

    function emit(status, message, error) {
      if (status) state.status = status;
      if (message !== undefined) state.message = message;
      state.syncError = error ? String(error.message || error) : null;
      const snapshot = publicState();
      listeners.forEach(listener => { try { listener(snapshot); } catch { /* UI listeners are isolated */ } });
      return snapshot;
    }

    function saveConfig(config) {
      state.config = Object.assign({}, config);
      storage.setItem(CONFIG_KEY, JSON.stringify(state.config));
    }

    async function ensureWorkspace() {
      if (state.workspaceId) return state.workspaceId;
      if (state.config.workspaceId) {
        state.workspaceId = state.config.workspaceId;
        return state.workspaceId;
      }
      const result = await state.client.rpc('bootstrap_clipkit_workspace', {workspace_name: state.config.workspaceName || 'ClipKit'});
      if (result.error) throw result.error;
      state.workspaceId = String(result.data || '');
      if (!state.workspaceId) throw new Error('Supabase did not return a workspace ID');
      saveConfig(Object.assign({}, state.config, {workspaceId: state.workspaceId}));
      return state.workspaceId;
    }

    async function initialize() {
      state.config = readConfig(storage);
      if (!state.config.enabled || !state.config.url || !state.config.publishableKey) {
        state.client = null;
        state.session = null;
        state.workspaceId = '';
        return emit('disabled', 'Cloud ยังไม่เปิดใช้');
      }
      const factory = injected.createClient || (global.supabase && global.supabase.createClient);
      if (typeof factory !== 'function') return emit('error', 'โหลด Supabase client ไม่สำเร็จ', new Error('supabase-js unavailable'));
      state.client = factory(state.config.url, state.config.publishableKey, {auth: {persistSession: true, autoRefreshToken: true, detectSessionInUrl: true}});
      const sessionResult = await state.client.auth.getSession();
      if (sessionResult.error) return emit('error', 'ตรวจสอบ Session ไม่สำเร็จ', sessionResult.error);
      state.session = sessionResult.data && sessionResult.data.session || null;
      state.workspaceId = state.config.workspaceId || '';
      if (state.client.auth.onAuthStateChange) {
        state.client.auth.onAuthStateChange((_event, session) => {
          state.session = session || null;
          if (!session) emit('signed-out', 'กรุณาเข้าสู่ระบบ');
        });
      }
      if (!state.session) return emit('signed-out', 'กรุณาเข้าสู่ระบบ');
      try {
        await ensureWorkspace();
        return emit(global.navigator && global.navigator.onLine === false ? 'offline' : 'online', 'เชื่อมต่อ Cloud แล้ว');
      } catch (error) {
        return emit('error', 'เตรียม Workspace ไม่สำเร็จ', error);
      }
    }

    async function configure(input) {
      const config = validateConfig(input);
      saveConfig(config);
      return initialize();
    }

    async function disable() {
      await assertNoPendingLocalChanges();
      if (state.client && state.session) await state.client.auth.signOut();
      saveConfig({url: '', publishableKey: '', workspaceId: '', workspaceName: 'ClipKit', enabled: false});
      state.client = null;
      state.session = null;
      state.workspaceId = '';
      return emit('disabled', 'Cloud ปิดอยู่');
    }

    async function signIn(email, password) {
      if (!state.client) await initialize();
      if (!state.client) throw new Error('กรุณาตั้งค่า Supabase ก่อน');
      emit('syncing', 'กำลังเข้าสู่ระบบ…');
      const result = await state.client.auth.signInWithPassword({email: String(email || '').trim(), password: String(password || '')});
      if (result.error) {
        emit('error', 'เข้าสู่ระบบไม่สำเร็จ', result.error);
        throw result.error;
      }
      state.session = result.data.session;
      await ensureWorkspace();
      emit('online', 'เข้าสู่ระบบแล้ว');
      return publicState();
    }

    async function signOut() {
      await assertNoPendingLocalChanges();
      if (state.client) {
        const result = await state.client.auth.signOut();
        if (result && result.error) throw result.error;
      }
      state.session = null;
      emit('signed-out', 'ออกจากระบบแล้ว');
      return publicState();
    }

    function assertWritable() {
      if (!state.config.enabled) return true;
      if (!state.config.migratedAt) return true;
      if (!state.session) throw new Error('กรุณาเข้าสู่ระบบก่อนแก้ข้อมูล');
      if (global.navigator && global.navigator.onLine === false) throw new Error('Offline: เปิดดูได้อย่างเดียว');
      if (!['online', 'syncing', 'error'].includes(state.status)) throw new Error(state.message || 'Cloud ยังไม่พร้อมบันทึก');
      return true;
    }

    async function assertNoRevisionConflicts(table, batch, pendingAudits) {
      if (!VERSIONED_TABLES.has(table) || !batch.length) return;
      const ids = batch.map(row => row.id);
      const query = state.client.from(table)
        .select('*')
        .eq('workspace_id', await ensureWorkspace())
        .in('id', ids);
      const result = await query;
      if (result.error) throw result.error;
      const incomingById = new Map(batch.map(row => [String(row.id), row]));
      for (const remote of result.data || []) {
        const incoming = incomingById.get(String(remote.id));
        if (!incoming) continue;
        const remoteVersion = Number(remote.record_version) || 1;
        const incomingVersion = Number(incoming.record_version) || 1;
        const entityId = table === 'publication_rates' ? String(incoming.payload && incoming.payload.id) : String(incoming.id);
        const edits = (pendingAudits || []).filter(row => String(row.entity_id) === entityId);
        const baselines = edits.map(row => row.before_value && Number(row.before_value.recordVersion))
          .filter(value => Number.isInteger(value) && value >= 0);
        const baselineVersion = baselines.length ? Math.min(...baselines) : null;
        const matchesOwnPartialWrite = edits.some(row => Number(row.revision) === remoteVersion
          && row.after_value && iso(row.after_value.updatedAt) === iso(remote.updated_at));
        const explicitlyResolved = edits.some(row => row.action === 'conflict-keep-local'
          && row.before_value && Number(row.before_value.recordVersion) === remoteVersion
          && iso(row.before_value.updatedAt) === iso(remote.updated_at));
        const changedAfterLocalBase = baselineVersion !== null && remoteVersion > baselineVersion && !matchesOwnPartialWrite && !explicitlyResolved;
        const sameVersionChangedElsewhere = remoteVersion === incomingVersion
          && iso(remote.updated_at) !== iso(incoming.updated_at);
        if (remoteVersion > incomingVersion || sameVersionChangedElsewhere || changedAfterLocalBase) {
          const error = new Error(`ข้อมูล ${table}/${remote.id} ถูกแก้จากอีกเครื่อง กรุณา Refresh จาก Cloud ก่อนแก้ต่อ`);
          error.code = 'REVISION_CONFLICT';
          error.table = table;
          error.recordId = remote.id;
          error.conflict = {table, recordId: String(remote.id), local: incoming, remote};
          throw error;
        }
      }
    }

    async function upsertBatches(table, rows, progress, options) {
      for (let index = 0; index < rows.length; index += BATCH_SIZE) {
        const batch = rows.slice(index, index + BATCH_SIZE);
        if (!(options && options.skipConflictCheck)) await assertNoRevisionConflicts(table, batch, options && options.pendingAudits);
        const result = await state.client.from(table).upsert(batch, {onConflict: 'workspace_id,id'});
        if (result.error) throw result.error;
        if (progress) progress({table, completed: Math.min(index + batch.length, rows.length), total: rows.length});
      }
    }

    async function insertNewAuditEvents(rows, remoteRows, progress) {
      const known = new Set(remoteRows.map(row => String(row.id)));
      const pending = rows.filter(row => !known.has(String(row.id)));
      for (let index = 0; index < pending.length; index += BATCH_SIZE) {
        const batch = pending.slice(index, index + BATCH_SIZE);
        const result = await state.client.from('audit_events').insert(batch);
        if (result.error) throw result.error;
        if (progress) progress({table: 'audit_events', completed: Math.min(index + batch.length, pending.length), total: pending.length});
      }
      return pending.length;
    }

    function changedRows(table, local, remote, dirtyIds, dirtyPublicationIds) {
      const existing = new Map(remote.map(row => [String(row.id), row]));
      return local.filter(row => {
        const old = existing.get(String(row.id));
        if (table === 'publications') return !old || dirtyPublicationIds.has(String(row.id)) && (row.normalized_name !== old.normalized_name
          || row.name !== old.name || iso(row.deleted_at) !== iso(old.deleted_at));
        if (old && !dirtyIds.has(String(row.id)) && !dirtyIds.has(String(row.payload && row.payload.id))) return false;
        return !old || Number(row.record_version) !== Number(old.record_version)
          || iso(row.updated_at) !== iso(old.updated_at)
          || iso(row.deleted_at) !== iso(old.deleted_at);
      });
    }

    async function pushLocalSnapshot(options) {
      assertWritable();
      const workspaceId = await ensureWorkspace();
      const snapshot = (options && options.snapshot) || await collectPersistedSnapshot(options && options.adapter, options && options.db);
      const rows = buildCloudRows(snapshot, workspaceId);
      emit('syncing', 'กำลังส่งข้อมูลขึ้น Cloud…');
      try {
        const migration = Boolean(options && options.migration);
        const remote = migration ? null : Object.fromEntries(await Promise.all(
          ['projects', 'platforms', 'publications', 'publication_rates', 'news_entries', 'audit_events']
            .map(async table => [table, await selectWorkspaceTable(table)])));
        const pendingAudits = migration ? rows.audit_events
          : rows.audit_events.filter(row => !remote.audit_events.some(old => String(old.id) === String(row.id)));
        const dirtyIds = new Set(pendingAudits.map(row => String(row.entity_id || '')));
        const dirtyPublicationIds = new Set(rows.publication_rates
          .filter(row => dirtyIds.has(String(row.payload && row.payload.id)))
          .map(row => String(row.publication_id)));
        dirtyIds.forEach(id => dirtyPublicationIds.add(id));
        state.pendingCount = pendingAudits.length;
        state.pendingEntityIds = pendingAudits.map(row => String(row.entity_id || ''));
        const counts = {};
        for (const table of ['projects', 'platforms', 'publications', 'publication_rates', 'news_entries', 'audit_events']) {
          const batch = migration ? rows[table] : table === 'audit_events' ? [] : changedRows(table, rows[table], remote[table], dirtyIds, dirtyPublicationIds);
          if (table === 'audit_events') counts[table] = migration
            ? await insertNewAuditEvents(rows[table], [], options && options.onProgress)
            : await insertNewAuditEvents(rows[table], remote.audit_events, options && options.onProgress);
          else { await upsertBatches(table, batch, options && options.onProgress, {skipConflictCheck: migration, pendingAudits}); counts[table] = batch.length; }
        }
        state.lastSyncedAt = new Date().toISOString();
        if (options && options.migration) saveConfig(Object.assign({}, state.config, {migratedAt: state.lastSyncedAt}));
        state.pendingCount = 0;
        state.pendingEntityIds = [];
        state.conflict = null;
        emit('online', 'บันทึกขึ้น Cloud แล้ว');
        return {ok: true, counts, workspaceId};
      } catch (error) {
        state.conflict = error.conflict || null;
        emit('error', 'ส่งข้อมูลขึ้น Cloud ไม่สำเร็จ', error);
        throw error;
      }
    }

    async function selectWorkspaceTable(table) {
      const resultRows = [];
      for (let start = 0; ; start += READ_BATCH_SIZE) {
        const result = await state.client.from(table).select('*').eq('workspace_id', await ensureWorkspace()).order('id', {ascending: true}).range(start, start + READ_BATCH_SIZE - 1);
        if (result.error) throw result.error;
        resultRows.push(...(result.data || []));
        if (!result.data || result.data.length < READ_BATCH_SIZE) break;
      }
      return resultRows;
    }

    async function assertNoPendingLocalChanges(db) {
      if (!state.config.migratedAt) return true;
      const database = db || global.ClipKitDB;
      if (!database) throw new Error('ตรวจข้อมูลค้าง Sync ในเครื่องไม่ได้');
      const localAudits = await database.run('auditEvents', 'readonly', transaction => database.request(transaction.objectStore('auditEvents').getAll()));
      if (!localAudits || !localAudits.length) return true;
      if (!state.session || (global.navigator && global.navigator.onLine === false)) {
        throw new Error('ต้องเชื่อมต่อ Cloud เพื่อตรวจข้อมูลค้าง Sync ก่อนออกจากระบบ');
      }
      const cloudAuditIds = new Set((await selectWorkspaceTable('audit_events')).map(row => String(row.id)));
      const pending = localAudits.filter(row => !cloudAuditIds.has(String(row.id)));
      if (pending.length) {
        state.pendingCount = pending.length;
        state.pendingEntityIds = pending.map(row => String(row.entityId || ''));
        const error = new Error(`มี ${pending.length} การแก้ไขในเครื่องที่ยังไม่ขึ้น Cloud · กด Retry ก่อนออกจากระบบ`);
        error.code = 'PENDING_SYNC';
        emit('error', error.message, error);
        throw error;
      }
      return true;
    }

    function cloudRowsToLocal(data) {
      const projects = data.projects.map(row => Object.assign({}, row.payload || {}, {id: row.id, name: row.name, clientName: row.client_name, settings: row.settings || {}, recordVersion: row.record_version, createdAt: row.created_at, updatedAt: row.updated_at, deletedAt: row.deleted_at}));
      const platforms = data.platforms.map(row => Object.assign({}, row.payload || {}, {id: row.id, name: row.name, dbCode: row.db_code, fileCode: row.file_code, aliases: row.aliases || [], builtin: row.builtin, active: row.active, recordVersion: row.record_version, createdAt: row.created_at, updatedAt: row.updated_at, deletedAt: row.deleted_at}));
      const media = [];
      const seenMedia = new Set();
      for (const rate of data.publication_rates) {
        const record = Object.assign({}, rate.payload || {}, {id: (rate.payload && rate.payload.id) || rate.id, platform: (rate.payload && rate.payload.platform) || rate.platform_id, prValue: rate.pr_value, recordVersion: rate.record_version, createdAt: rate.created_at, updatedAt: rate.updated_at, deletedAt: rate.deleted_at});
        if (!seenMedia.has(String(record.id))) { seenMedia.add(String(record.id)); media.push(record); }
      }
      for (const publication of data.publications) {
        const record = Object.assign({}, publication.payload || {}, {id: publication.id, publication: publication.name, name: publication.name, source: publication.source, recordVersion: publication.record_version, createdAt: publication.created_at, updatedAt: publication.updated_at, deletedAt: publication.deleted_at});
        if (!seenMedia.has(String(record.id))) { seenMedia.add(String(record.id)); media.push(record); }
      }
      const entries = data.news_entries.map(row => Object.assign({}, row.payload || {}, {id: row.id, projectId: row.project_id, publicationId: row.publication_id, publicationDisplayOverride: row.publication_name_snapshot, platformId: row.platform_id, publishedDate: row.published_date, urlOriginal: row.url_original, urlCanonical: row.url_canonical, urlDisplay: row.url_display, urlFingerprint: row.url_fingerprint, platformContentId: row.platform_content_id, prValueSnapshot: row.pr_value_snapshot, prSource: row.pr_source, workflowStatus: row.workflow_status, recordVersion: row.record_version, createdAt: row.created_at, updatedAt: row.updated_at, deletedAt: row.deleted_at, cloudLocalFilesAvailable: false}));
      const auditEvents = data.audit_events.map(row => ({id: row.id, entityType: row.entity_type, entityId: row.entity_id, action: row.action, source: row.source, before: row.before_value, after: row.after_value, revision: row.revision, createdAt: row.created_at}));
      return {projects, platforms, media, entries, auditEvents};
    }

    async function pullCloudSnapshot() {
      if (!state.session) throw new Error('กรุณาเข้าสู่ระบบก่อน Refresh');
      if (global.navigator && global.navigator.onLine === false) return emit('offline', 'Offline: กำลังใช้ข้อมูลล่าสุดในเครื่อง');
      emit('syncing', 'กำลังโหลดข้อมูลล่าสุด…');
      try {
        const names = ['projects', 'platforms', 'publications', 'publication_rates', 'news_entries', 'audit_events'];
        const values = await Promise.all(names.map(selectWorkspaceTable));
        const data = Object.fromEntries(names.map((name, index) => [name, values[index]]));
        const records = cloudRowsToLocal(data);
        state.lastSyncedAt = new Date().toISOString();
        if (!state.config.migratedAt && names.some(name => data[name].length > 0)) {
          saveConfig(Object.assign({}, state.config, {migratedAt: state.lastSyncedAt}));
        }
        emit('online', 'โหลดข้อมูล Cloud แล้ว');
        return records;
      } catch (error) {
        emit('error', 'โหลดข้อมูล Cloud ไม่สำเร็จ', error);
        throw error;
      }
    }

    async function replaceBusinessCache(records, db) {
      const database = db || global.ClipKitDB;
      if (!database) throw new Error('ClipKit database is unavailable');
      const localAudits = await database.run('auditEvents', 'readonly', transaction => database.request(transaction.objectStore('auditEvents').getAll()));
      const cloudAuditIds = new Set((records.auditEvents || []).map(row => String(row.id)));
      const pending = (localAudits || []).filter(row => !cloudAuditIds.has(String(row.id)));
      if (state.config.migratedAt && pending.length) {
        state.pendingCount = pending.length;
        state.pendingEntityIds = pending.map(row => String(row.entityId || ''));
        const error = new Error(`มี ${pending.length} การแก้ไขในเครื่องที่ยังไม่ขึ้น Cloud · กด Retry ก่อน Refresh`);
        error.code = 'PENDING_SYNC';
        emit('error', error.message, error);
        throw error;
      }
      const captures = await database.run('captures', 'readonly', transaction => database.request(transaction.objectStore('captures').getAll()));
      const localEntryIds = new Set((captures || []).map(record => String(record.entryId || '')).filter(Boolean));
      records.entries = (records.entries || []).map(record => Object.assign({}, record, {
        cloudLocalFilesAvailable: localEntryIds.has(String(record.id))
      }));
      await database.run(BUSINESS_STORES, 'readwrite', async transaction => {
        for (const storeName of BUSINESS_STORES) {
          const store = transaction.objectStore(storeName);
          await database.request(store.clear());
          for (const record of records[storeName] || []) await database.request(store.put(record));
        }
      });
      return records;
    }

    async function clearBusinessCache(db) {
      const database = db || global.ClipKitDB;
      if (!database) return;
      await database.run(BUSINESS_STORES, 'readwrite', async transaction => {
        await Promise.all(BUSINESS_STORES.map(name => database.request(transaction.objectStore(name).clear())));
        const now = new Date().toISOString();
        await database.request(transaction.objectStore('projects').put({id: 'default', name: 'Signed out', clientName: 'Signed out', settings: {}, createdAt: now, updatedAt: now, deletedAt: null, recordVersion: 1}));
      });
    }

    async function preflightMigration() {
      const report = {ok: true, issues: []};
      if (global._clipkitMigrationWarning) report.issues.push({code: 'MIGRATION_WARNING', message: global._clipkitMigrationWarning.message || 'Legacy migration warning'});
      if (global.ClipKitIntegrity) {
        const quick = await global.ClipKitIntegrity.quickCheck();
        const deep = await global.ClipKitIntegrity.deepAudit();
        report.issues.push(...(quick.issues || []), ...(deep.issues || []).filter(issue => BLOCKING_INTEGRITY_CODES.has(issue.code)));
      }
      report.ok = report.issues.length === 0;
      return report;
    }

    async function handleConnectivity(online) {
      if (!state.config.enabled) return publicState();
      if (!online) return emit('offline', 'Offline: เปิดดูได้อย่างเดียว');
      if (!state.session) return emit('signed-out', 'กรุณาเข้าสู่ระบบ');
      return emit('online', 'กลับมาออนไลน์แล้ว');
    }

    return {
      getState: publicState,
      getConfig: () => Object.assign({}, state.config),
      onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      configure,
      disable,
      initialize,
      signIn,
      signOut,
      assertWritable,
      ensureWorkspace,
      collectLocalSnapshot,
      collectPersistedSnapshot,
      buildCloudRows,
      pushLocalSnapshot,
      pullCloudSnapshot,
      replaceBusinessCache,
      clearBusinessCache,
      assertNoPendingLocalChanges,
      preflightMigration,
      handleConnectivity
    };
  }

  global.ClipKitCloudFactory = {createController, buildCloudRows, includeCatalogInSnapshot, validateConfig, normalizedName, collectPersistedSnapshot};
  global.ClipKitCloud = createController();
}(globalThis));
