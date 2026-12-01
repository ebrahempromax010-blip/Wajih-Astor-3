import type {
  AccentColor,
  BrandCategory,
  Language,
  ThemeMode,
  WallpaperOption,
} from '../types/store';

export type GivyAppAction =
  | { type: 'set_theme'; themeMode: ThemeMode }
  | { type: 'set_accent'; accentColor: AccentColor }
  | { type: 'set_language'; lang: Language }
  | { type: 'set_wallpaper'; wallpaperId: string }
  | { type: 'filter_category'; category: BrandCategory }
  | { type: 'open_cart' }
  | { type: 'open_settings' }
  | { type: 'internal_repair_and_refresh'; shouldReload: boolean; reason?: string };

const VALID_THEMES = new Set<ThemeMode>([
  'auto',
  'day',
  'evening',
  'sky',
  'modern-dark',
  'amoled',
]);
const VALID_ACCENTS = new Set<AccentColor>(['gold', 'sky', 'emerald', 'violet']);
const VALID_LANGS = new Set<Language>(['ar', 'en']);
const VALID_CATEGORIES = new Set<BrandCategory>([
  'all',
  'Samsung',
  'Apple',
  'Xiaomi',
  'OPPO',
  'Vivo',
  'Infinix',
  'used',
  'accessories',
  'maintenance',
  'deals',
]);

const ADMIN_GUARD_PATTERN =
  /(?:لوح[هة]\s*(?:الادمن|الاداره|التحكم)|admin\s*panel|admin\s*pin|كلمة\s*سر|باسورد|مفاتيح\s*ال|api\s*key|تعديل\s*(?:الاسعار|المنتجات)|حذف\s*منتج)/i;

const GIVY_CMD_REGEX = /<!--\s*GIVY_CMD\s*:\s*(\[[\s\S]*?\])\s*-->/gi;

export function stripStreamingCommandMarker(partialText: string): string {
  const withoutComplete = String(partialText || '').replace(GIVY_CMD_REGEX, '');
  const partialIdx = withoutComplete.search(/<!--\s*GIVY_CMD/i);
  if (partialIdx !== -1) {
    return withoutComplete.slice(0, partialIdx).trimEnd();
  }
  return withoutComplete.trimEnd();
}

export function stripAndParseGivyCommands(
  rawText: string,
  allowedWallpaperIds?: string[]
): { cleanText: string; actions: GivyAppAction[] } {
  const actions: GivyAppAction[] = [];
  const wallpaperSet = allowedWallpaperIds ? new Set(allowedWallpaperIds) : null;

  const cleanText = String(rawText || '')
    .replace(GIVY_CMD_REGEX, (_full, jsonPayload: string) => {
      try {
        const parsed = JSON.parse(jsonPayload);
        if (!Array.isArray(parsed)) return '';
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue;
          const cmd = item as Record<string, unknown>;
          switch (cmd.type) {
            case 'set_theme': {
              const t = String(cmd.themeMode || '') as ThemeMode;
              if (VALID_THEMES.has(t)) {
                actions.push({ type: 'set_theme', themeMode: t });
              }
              break;
            }
            case 'set_accent': {
              const a = String(cmd.accentColor || '') as AccentColor;
              if (VALID_ACCENTS.has(a)) {
                actions.push({ type: 'set_accent', accentColor: a });
              }
              break;
            }
            case 'set_language': {
              const l = String(cmd.lang || '') as Language;
              if (VALID_LANGS.has(l)) {
                actions.push({ type: 'set_language', lang: l });
              }
              break;
            }
            case 'set_wallpaper': {
              const wpId = String(cmd.wallpaperId || '').trim();
              if (
                wpId &&
                /^[a-z0-9_-]{3,64}$/i.test(wpId) &&
                (!wallpaperSet || wallpaperSet.has(wpId))
              ) {
                actions.push({ type: 'set_wallpaper', wallpaperId: wpId });
              }
              break;
            }
            case 'filter_category': {
              const cat = String(cmd.category || '') as BrandCategory;
              if (VALID_CATEGORIES.has(cat)) {
                actions.push({ type: 'filter_category', category: cat });
              }
              break;
            }
            case 'open_cart':
              actions.push({ type: 'open_cart' });
              break;
            case 'open_settings':
              actions.push({ type: 'open_settings' });
              break;
            case 'internal_repair_and_refresh':
              actions.push({
                type: 'internal_repair_and_refresh',
                shouldReload: Boolean(cmd.shouldReload),
                reason: typeof cmd.reason === 'string' ? cmd.reason.slice(0, 120) : undefined,
              });
              break;
            default:
              // Reject unknown or non-storefront actions strictly
              break;
          }
        }
      } catch {
        // Ignore malformed directive JSON
      }
      return '';
    })
    .trim();

  return { cleanText, actions };
}

function normalizeArabicForIntent(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه');
}

export function detectDeterministicAppActions(
  userMessage: string,
  options: {
    currentWallpaperId: string;
    availableWallpapers: WallpaperOption[];
    currentThemeMode: ThemeMode;
  }
): GivyAppAction[] {
  const norm = normalizeArabicForIntent(userMessage);
  if (!norm || ADMIN_GUARD_PATTERN.test(norm)) {
    return [];
  }

  const actions: GivyAppAction[] = [];

  // 1. Language switch
  if (
    /(?:اقلب|حول|غير|خل[ي]?)\s*(?:اللغ[هة]|الموقع|التطبيق)?\s*(?:الى|لل|ل)?\s*(?:ال)?(?:انجليزي[هة]|انجليزي|english)|switch\s+(?:language\s+)?to\s+english|english\s+mode/i.test(
      norm
    )
  ) {
    actions.push({ type: 'set_language', lang: 'en' });
  } else if (
    /(?:اقلب|حول|غير|خل[ي]?)\s*(?:اللغ[هة]|الموقع|التطبيق)?\s*(?:الى|لل|ل)?\s*(?:ال)?(?:عربي[هة]|عربي|arabic)|switch\s+(?:language\s+)?to\s+arabic|arabic\s+mode/i.test(
      norm
    )
  ) {
    actions.push({ type: 'set_language', lang: 'ar' });
  }

  // 2. Theme / Lighting switch
  if (/(?:اموليد|amoled|سواد\s*فائق|داكن\s*فائق)/i.test(norm)) {
    actions.push({ type: 'set_theme', themeMode: 'amoled' });
  } else if (
    /(?:(?:الى|لل|ل)?\s*(?:ال)?(?:وضع|لون|مظهر|ثيم|تطبيق)|(?:غير|حول|خل[ي]?ه?))\s*(?:الى|لل|ل)?\s*(?:ال)?(?:وضع|لون|مظهر|ثيم)?\s*(?:الى|لل|ل)?\s*(?:ال)?(?:داكن|دارك|ليلي)|dark\s*mode|night\s*theme/i.test(
      norm
    )
  ) {
    actions.push({ type: 'set_theme', themeMode: 'modern-dark' });
  } else if (
    /(?:(?:الى|لل|ل)?\s*(?:ال)?(?:وضع|لون|مظهر|ثيم|تطبيق)|(?:غير|حول|خل[ي]?ه?))\s*(?:الى|لل|ل)?\s*(?:ال)?(?:وضع|لون|مظهر|ثيم)?\s*(?:الى|لل|ل)?\s*(?:ال)?(?:صباحي|نهاري|فاتح|ابيض)|light\s*mode|day\s*theme/i.test(
      norm
    )
  ) {
    actions.push({ type: 'set_theme', themeMode: 'day' });
  } else if (
    /(?:المسائي|مسائي|evening\s*theme|غروب)/i.test(norm) &&
    /(?:غير|حول|خل|وضع|لون|مظهر|ثيم|theme)/i.test(norm)
  ) {
    actions.push({ type: 'set_theme', themeMode: 'evening' });
  } else if (
    /(?:سماوي|ازرق\s*سماوي|sky\s*theme)/i.test(norm) &&
    /(?:غير|حول|خل|وضع|لون|مظهر|ثيم|theme)/i.test(norm)
  ) {
    if (/(?:لون\s*الازرار|لون\s*التحديد|accent)/i.test(norm)) {
      actions.push({ type: 'set_accent', accentColor: 'sky' });
    } else {
      actions.push({ type: 'set_theme', themeMode: 'sky' });
    }
  } else if (
    /(?:وضع\s*تلقائي|تلقائي|auto\s*theme)/i.test(norm) &&
    /(?:غير|حول|خل|وضع|مظهر|ثيم|theme)/i.test(norm)
  ) {
    actions.push({ type: 'set_theme', themeMode: 'auto' });
  }

  // 3. Accent color switch
  if (/(?:غير|حول|خل[ي]?)\s*(?:اللون|لون\s*الواجهة|الازرار)?\s*(?:الى|لل|ل)?\s*(?:ال)?(?:اخضر|emerald)/i.test(norm)) {
    actions.push({ type: 'set_accent', accentColor: 'emerald' });
  } else if (
    /(?:غير|حول|خل[ي]?)\s*(?:اللون|لون\s*الواجهة|الازرار)?\s*(?:الى|لل|ل)?\s*(?:ال)?(?:بنفسجي|violet|purple)/i.test(
      norm
    )
  ) {
    actions.push({ type: 'set_accent', accentColor: 'violet' });
  } else if (
    /(?:غير|حول|خل[ي]?)\s*(?:اللون|لون\s*الواجهة|الازرار)?\s*(?:الى|لل|ل)?\s*(?:ال)?(?:ذهبي|gold)/i.test(norm) &&
    !/(?:شبك[هة]|خلفي[هة])/i.test(norm)
  ) {
    actions.push({ type: 'set_accent', accentColor: 'gold' });
  }

  // 4. Wallpaper switch
  const mentionsWallpaper =
    /(?:الخلفي[هة]|خلفي[هة]|خلفيات|wallpaper|background)/i.test(norm);
  if (mentionsWallpaper && options.availableWallpapers.length > 0) {
    let targetWp: WallpaperOption | undefined;
    if (/(?:مائي[هة]|العلام[هة]|وجيه|watermark)/i.test(norm)) {
      targetWp = options.availableWallpapers.find((w) => w.id === 'wp-wageeh-watermark');
    } else if (/(?:صافي|ساد[هة]|بدون\s*نقش|clean|minimal)/i.test(norm)) {
      targetWp = options.availableWallpapers.find((w) => w.id === 'wp-clean-minimal');
    } else if (/(?:ذهبي|شبك[هة]|grid|هندسي)/i.test(norm)) {
      targetWp = options.availableWallpapers.find((w) => w.id === 'wp-gold-grid');
    } else if (/(?:كربون|الياف|carbon)/i.test(norm)) {
      targetWp = options.availableWallpapers.find((w) => w.id === 'wp-royal-carbon');
    } else {
      // Pick the next available wallpaper ("للخلفيات التانية الموجودة" / "غير الخلفية")
      const idx = options.availableWallpapers.findIndex(
        (w) => w.id === options.currentWallpaperId
      );
      const nextIdx = idx >= 0 ? (idx + 1) % options.availableWallpapers.length : 1 % options.availableWallpapers.length;
      targetWp = options.availableWallpapers[nextIdx];
    }

    if (targetWp) {
      actions.push({ type: 'set_wallpaper', wallpaperId: targetWp.id });
    }
  }

  // 5. Open cart / settings
  if (/(?:افتح|وريني|شوف)\s*(?:ال)?(?:سلة|سله|عربه)|open\s*(?:the\s*)?cart/i.test(norm)) {
    actions.push({ type: 'open_cart' });
  }
  if (
    /(?:افتح|اعرض)\s*(?:ال)?(?:اعدادات|تفضيلات|ثيمات)|open\s*(?:user\s*)?settings/i.test(norm)
  ) {
    actions.push({ type: 'open_settings' });
  }

  // 6. Explicit page refresh / internal repair request
  const asksRefresh =
    /(?:اعمل|سو[ي]?)\s*ريفريش|ريفريش\s*للصفح[هة]|اعاد[هة]\s*تحميل|حد[ثّ]\s*الصفح[هة]|reload\s*(?:the\s*)?page|refresh\s*(?:the\s*)?page/i.test(
      norm
    );
  const asksCodeRepair =
    /(?:اصلح|صلح)\s*(?:المشكل[هة]|الكود|العطل|التطبيق)|كتابة\s*كود|برمجي|fix\s+(?:the\s+)?(?:bug|code|app|issue)/i.test(
      norm
    );
  if (asksRefresh || asksCodeRepair) {
    actions.push({
      type: 'internal_repair_and_refresh',
      shouldReload: asksRefresh,
      reason: asksRefresh ? 'requested_refresh' : 'requested_repair',
    });
  }

  return actions;
}

export function mergeUniqueAppActions(...lists: GivyAppAction[][]): GivyAppAction[] {
  const seen = new Set<string>();
  const out: GivyAppAction[] = [];
  for (const list of lists) {
    for (const act of list) {
      const sig =
        act.type === 'internal_repair_and_refresh'
          ? `${act.type}:${act.shouldReload}`
          : JSON.stringify(act);
      if (!seen.has(sig)) {
        seen.add(sig);
        out.push(act);
      }
    }
  }
  return out;
}
