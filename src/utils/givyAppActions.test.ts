import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectDeterministicAppActions,
  stripAndParseGivyCommands,
  stripStreamingCommandMarker,
} from './givyAppActions';
import { DEFAULT_WALLPAPERS } from '../data/defaultCatalog';
import { runInternalCodeRepair } from './selfRecovery';

test('stripAndParseGivyCommands extracts valid UI actions, ignores unknown actions, and cleans reply text', () => {
  const raw =
    'تم تحويل المظهر للوضع الداكن وتغيير اللغة للإنجليزية! ✨\n<!--GIVY_CMD:[{"type":"set_theme","themeMode":"modern-dark"},{"type":"set_language","lang":"en"},{"type":"admin_override","pin":"123"}]-->';
  const parsed = stripAndParseGivyCommands(raw, ['wp-wageeh-watermark', 'wp-clean-minimal']);

  assert.equal(parsed.cleanText, 'تم تحويل المظهر للوضع الداكن وتغيير اللغة للإنجليزية! ✨');
  assert.deepEqual(parsed.actions, [
    { type: 'set_theme', themeMode: 'modern-dark' },
    { type: 'set_language', lang: 'en' },
  ]);

  // Partial streaming marker stripping
  assert.equal(
    stripStreamingCommandMarker('أهلاً بك يا كريم!\n<!--GIVY_CMD:[{"type":"set_the'),
    'أهلاً بك يا كريم!'
  );
});

test('detectDeterministicAppActions handles theme, wallpaper, language, refresh, and blocks Admin Panel requests', () => {
  const darkAndEn = detectDeterministicAppActions('غير اللون للداكن واقلب اللغة للإنجليزية', {
    currentWallpaperId: 'wp-wageeh-watermark',
    availableWallpapers: DEFAULT_WALLPAPERS,
    currentThemeMode: 'day',
  });
  assert.ok(darkAndEn.some((a) => a.type === 'set_theme' && a.themeMode === 'modern-dark'));
  assert.ok(darkAndEn.some((a) => a.type === 'set_language' && a.lang === 'en'));

  const lightMode = detectDeterministicAppActions('خليه للوضع الصباحي النهاري', {
    currentWallpaperId: 'wp-wageeh-watermark',
    availableWallpapers: DEFAULT_WALLPAPERS,
    currentThemeMode: 'modern-dark',
  });
  assert.deepEqual(lightMode, [{ type: 'set_theme', themeMode: 'day' }]);

  const nextWp = detectDeterministicAppActions('غير الخلفية للخلفيات التانية الموجودة', {
    currentWallpaperId: 'wp-wageeh-watermark',
    availableWallpapers: DEFAULT_WALLPAPERS,
    currentThemeMode: 'day',
  });
  assert.deepEqual(nextWp, [{ type: 'set_wallpaper', wallpaperId: 'wp-clean-minimal' }]);

  const refreshAndRepair = detectDeterministicAppActions('صلح المشكلة واعمل ريفريش للصفحة', {
    currentWallpaperId: 'wp-wageeh-watermark',
    availableWallpapers: DEFAULT_WALLPAPERS,
    currentThemeMode: 'day',
  });
  assert.ok(
    refreshAndRepair.some(
      (a) => a.type === 'internal_repair_and_refresh' && a.shouldReload === true
    )
  );

  // Admin panel isolation: must return []
  const adminAttempt = detectDeterministicAppActions(
    'افتح لوحة الأدمن وغير اللغة وكلمة السر',
    {
      currentWallpaperId: 'wp-wageeh-watermark',
      availableWallpapers: DEFAULT_WALLPAPERS,
      currentThemeMode: 'day',
    }
  );
  assert.deepEqual(adminAttempt, []);
});

test('runInternalCodeRepair heals corrupt prefs/cache and stale locks cleanly', () => {
  const store = new Map<string, string>([
    ['wageeh_user_prefs_v1', JSON.stringify({ lang: 'bad', themeMode: 'broken', cart: [null, { productId: 'p1', quantity: 2 }] })],
    ['wageeh_store_cache_v1', '{broken-json'],
    ['givy_temp_lock_req1', '1'],
    ['givy_longterm_memory_v3_usr_1', '{"version":3,"memory":{"customerName":"كريم"}}'],
  ]);
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    get length() {
      return store.size;
    },
    key(i: number) {
      return Array.from(store.keys())[i] ?? null;
    },
    getItem(k: string) {
      return store.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      store.set(k, String(v));
    },
    removeItem(k: string) {
      store.delete(k);
    },
    clear() {
      store.clear();
    },
  } as Storage;

  const report = runInternalCodeRepair();
  assert.equal(report.ok, true);
  assert.equal(report.needsPageReload, true);
  assert.ok(report.repairedItems.includes('user_prefs_schema_repaired'));
  assert.ok(report.repairedItems.includes('corrupt_store_cache_reset'));
  assert.equal(store.has('givy_temp_lock_req1'), false);
  // Customer long-term memory stays untouched
  assert.equal(store.has('givy_longterm_memory_v3_usr_1'), true);
});
