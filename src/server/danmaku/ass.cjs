const fs = require('node:fs');
const fsp = require('node:fs/promises');
const readline = require('node:readline');
const { temporaryMediaPath } = require('../recording/media-safety.cjs');
const {
  sourceTimestampFromCommand,
  sourceIdFromCommand
} = require('./dedupe.cjs');
const DANMAKU_STYLE_PRESETS = require('../../shared/danmaku-style-presets.json');
const { graphemes, parseEmoticons, maskEmojiText, isEmptyGuardToast, emojiWidthFactor } = require('./emoji.cjs');

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Number(value) || 0));
}

function normalizeBurnOverlayMode(value) {
  return value === 'danmaku' ? 'danmaku' : 'danmaku-gift';
}

function guardName(level) {
  if (level >= 3) return '舰长';
  if (level === 2) return '提督';
  if (level === 1) return '总督';
  return '大航海';
}

function danmakuCommandType(command) {
  return String(command?.cmd || 'UNKNOWN').split(':')[0] || 'UNKNOWN';
}

function getDanmakuEventVideoTime(event) {
  const videoTime = Number(event?.videoTime);
  if (Number.isFinite(videoTime)) return Math.max(0, videoTime);
  const legacyTime = Number(event?.time);
  return Number.isFinite(legacyTime) ? Math.max(0, legacyTime) : 0;
}

function normalizeEventTiming(timing) {
  if (typeof timing === 'number') {
    const time = Math.max(0, (Date.now() - timing) / 1000);
    return { receivedAt: Date.now(), receivedMono: 0, videoTime: time };
  }
  const receivedAt = Number(timing?.receivedAt || Date.now());
  const receivedMono = Number(timing?.receivedMono || 0);
  const videoTime = Number(timing?.videoTime);
  return {
    receivedAt: Number.isFinite(receivedAt) ? receivedAt : Date.now(),
    receivedMono: Number.isFinite(receivedMono) ? receivedMono : 0,
    videoTime: Number.isFinite(videoTime) ? Math.max(0, videoTime) : 0
  };
}

function normalizeSourceMeta(command, data, timing) {
  const sourceTimestamp = sourceTimestampFromCommand(command, data);
  return {
    schemaVersion: 2,
    videoTime: timing.videoTime,
    // Keep a mirrored legacy time field so existing external JSONL readers do
    // not break.  Internal ASS generation always prefers videoTime.
    time: timing.videoTime,
    receivedAt: timing.receivedAt,
    receivedMono: timing.receivedMono,
    sourceTimestamp: sourceTimestamp || undefined,
    sourceCmd: danmakuCommandType(command),
    sourceId: sourceIdFromCommand(command, data) || undefined
  };
}

function commandData(command) {
  const raw = command?.data;
  if (Array.isArray(raw)) {
    return raw.find((item) => item && typeof item === 'object') || {};
  }
  if (raw && typeof raw === 'object' && raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)) {
    // USER_TOAST_MSG_V2 has appeared both as a direct payload and as a
    // wrapper around the business payload across Bilibili deployments.
    return { ...raw, ...raw.data };
  }
  return raw && typeof raw === 'object' ? raw : {};
}

function normalizeAvatarUrl(...candidates) {
  for (const candidate of candidates) {
    const raw = typeof candidate === 'string' ? candidate.trim() : '';
    if (!raw || raw.length > 2048) continue;
    const source = raw.startsWith('//') ? `https:${raw}` : raw;
    try {
      const parsed = new URL(source);
      const host = parsed.hostname.toLowerCase();
      const isBilibiliImageHost =
        host === 'hdslb.com' ||
        host.endsWith('.hdslb.com') ||
        host === 'biliimg.com' ||
        host.endsWith('.biliimg.com');
      if (['http:', 'https:'].includes(parsed.protocol) && isBilibiliImageHost) {
        return parsed.toString();
      }
    } catch {
      // A malformed avatar field must never prevent the interaction itself
      // from being captured and burned.
    }
  }
  return '';
}

function eventAvatarUrl(data = {}, extra = {}) {
  return normalizeAvatarUrl(
    data.face,
    data.face_url,
    data.faceUrl,
    data.avatar,
    data.avatar_url,
    data.avatarUrl,
    data.user_info?.face,
    data.user_info?.face_url,
    data.user_info?.avatar,
    data.user_show_info?.face,
    data.user_show_info?.avatar,
    extra.face,
    extra.face_url,
    extra.avatar
  );
}

function normalizeDanmakuEvent(command, timing) {
  const type = danmakuCommandType(command);
  const normalizedTiming = normalizeEventTiming(timing);

  if (type === 'DANMU_MSG') {
    const info = command.info || [];
    const data = commandData(command);
    const text = String(info[1] || '');
    if (!text.trim()) return null;
    const uid = Number(info[2]?.[0] || 0);
    const avatarUrl = eventAvatarUrl(data, info[2] || {});
    const emoticons = parseEmoticons(command, text);
    return {
      ...normalizeSourceMeta(command, commandData(command), normalizedTiming),
      type: 'danmaku',
      uid,
      text,
      user: String(info[2]?.[1] || ''),
      color: Number(info[0]?.[3] || 0xffffff),
      ...(emoticons.length ? { emoticons } : {}),
      ...(avatarUrl ? { avatarUrl } : {})
    };
  }

  // COMBO_SEND is an update notification for a gift already represented by
  // SEND_GIFT.  It must never become a second standalone event or it inflates
  // the count during ASS aggregation.
  if (type === 'SEND_GIFT') {
    const data = commandData(command);
    const count = Number(data.num || data.combo_num || data.combo_count || 1);
    const unitPrice = Number(data.price || data.discount_price || 0) / 1000;
    const totalPrice = Number(data.total_coin || data.total_price || 0) / 1000 || unitPrice * count;
    const avatarUrl = eventAvatarUrl(data);
    return {
      ...normalizeSourceMeta(command, data, normalizedTiming),
      type: 'gift',
      uid: Number(data.uid || 0),
      user: String(data.uname || data.username || ''),
      giftName: String(data.giftName || data.gift_name || '礼物'),
      giftId: String(data.gift_id || data.giftId || ''),
      count,
      unitPrice,
      totalPrice,
      price: unitPrice,
      ...(avatarUrl ? { avatarUrl } : {})
    };
  }

  if (type === 'SUPER_CHAT_MESSAGE' || type === 'SUPER_CHAT_MESSAGE_JPN') {
    const data = commandData(command);
    const avatarUrl = eventAvatarUrl(data);
    return {
      ...normalizeSourceMeta(command, data, normalizedTiming),
      type: 'superchat',
      uid: Number(data.uid || 0),
      user: String(data.user_info?.uname || data.uname || ''),
      text: String(data.message || ''),
      price: Number(data.price || 0),
      duration: Number(data.time || data.duration || 60),
      ...(avatarUrl ? { avatarUrl } : {})
    };
  }

  if (type === 'GUARD_BUY' || type === 'USER_TOAST_MSG' || type === 'USER_TOAST_MSG_V2') {
    const data = commandData(command);
    const identity = data.uinfo?.base || data.user_info || data.user_show_info || {};
    const uid = Number(data.uid || data.uinfo?.uid || identity.uid || 0);
    const user = String(data.username || data.uname || identity.uname || identity.name || '');
    // An empty notification is not a purchase; defaults used to turn this
    // into a second anonymous card after the real GUARD_BUY.
    if (!uid && !user.trim() && !Number(data.guard_level) && !Number(data.price)) return null;
    const count = Number(data.num || 1);
    const unitPrice = Number(data.price || 0) / 1000;
    const avatarUrl = eventAvatarUrl(data);
    return {
      ...normalizeSourceMeta(command, data, normalizedTiming),
      type: 'guard',
      uid,
      user,
      giftName: String(data.gift_name || data.role_name || guardName(data.guard_level)),
      count,
      guardLevel: Number(data.guard_level || 0),
      unitPrice,
      totalPrice: unitPrice * count,
      price: unitPrice,
      ...(avatarUrl || normalizeAvatarUrl(identity.face) ? { avatarUrl: avatarUrl || normalizeAvatarUrl(identity.face) } : {})
    };
  }

  return null;
}

function classifyDanmakuEventIgnore(command, event) {
  const type = danmakuCommandType(command);
  if (event) return '';
  if (type === 'COMBO_SEND') return 'deliberatelyIgnored';
  if (type === 'DANMU_MSG') return 'filteredEvent';
  if (['SEND_GIFT', 'SUPER_CHAT_MESSAGE', 'SUPER_CHAT_MESSAGE_JPN', 'GUARD_BUY', 'USER_TOAST_MSG', 'USER_TOAST_MSG_V2'].includes(type)) {
    return 'malformedEvent';
  }
  return 'unsupportedCommand';
}

const CJK_FONT_BY_PLATFORM = { darwin: 'Hiragino Sans GB', linux: 'Noto Sans CJK SC' };
const DEFAULT_CJK_FONT = CJK_FONT_BY_PLATFORM[process.platform] || 'Microsoft YaHei';
const DEFAULT_DANMAKU_STYLE = {
  playWidth: 1920,
  playHeight: 1080,
  fontFamily: DEFAULT_CJK_FONT,
  danmakuFontSize: 38,
  danmakuOutline: 2,
  danmakuLanes: 8,
  danmakuDuration: 8,
  danmakuTop: 36,
  danmakuLineHeight: 46,
  boxFontSize: 29,
  panelLeft: 5,
  superChatLanes: 3,
  superChatBottom: 1070,
  superChatWidth: 375,
  superChatGap: 5,
  messageDuration: 5,
  giftLanes: 4,
  giftBottom: 922,
  giftWidth: 360,
  giftHeight: 58,
  giftAreaHeight: 260,
  giftGap: 10,
  giftRadius: 10,
  giftFontSize: 22,
  giftScrollDuration: 5
};

const DEFAULT_DANMAKU_STYLE_PRESET = 'current';
const DANMAKU_STYLE_LAYOUT_LIMITS = {
  panelLeft: [0, 2000],
  // Negative reference values are valid for portrait layouts: the extra
  // vertical canvas above the 1080p reference needs room to move a card stack
  // all the way to the top while keeping the default bottom anchoring intact.
  superChatBottom: [-4000, 4000],
  superChatWidth: [220, 1200],
  boxFontSize: [12, 80],
  danmakuTop: [0, 2000],
  // Optional absolute layout bounds for the rolling/side danmaku region.
  // When omitted, the named quarter/half/three-quarter preset is used.
  danmakuAreaTop: [0, 4000],
  danmakuAreaBottom: [1, 4000],
  danmakuFontSize: [12, 96],
  danmakuLineHeight: [16, 180],
  danmakuDuration: [2, 20]
};
const DANMAKU_STYLE_CAMEL_KEYS = {
  'superchat-lanes': 'superChatLanes',
  'superchat-bottom': 'superChatBottom',
  'superchat-width': 'superChatWidth',
  'superchat-gap': 'superChatGap'
};

const LEGACY_DEFAULT_DANMAKU_STYLE = {
  boxFontSize: 30,
  panelLeft: 34,
  superChatBottom: 618,
  giftBottom: 934,
  giftWidth: 460,
  giftHeight: 46,
  giftAreaHeight: 190,
  giftGap: 8,
  giftRadius: 12,
  giftFontSize: 18
};

function normalizeDanmakuStylePreset(value) {
  const preset = String(value || '').trim();
  return Object.prototype.hasOwnProperty.call(DANMAKU_STYLE_PRESETS, preset)
    ? preset
    : DEFAULT_DANMAKU_STYLE_PRESET;
}

function getDanmakuStylePreset(value) {
  const id = normalizeDanmakuStylePreset(value);
  return { id, ...DANMAKU_STYLE_PRESETS[id] };
}

function normalizeDanmakuStyleLayout(values = {}) {
  const source = values && typeof values === 'object' && !Array.isArray(values) ? values : {};
  const layout = {};
  for (const [key, [min, max]] of Object.entries(DANMAKU_STYLE_LAYOUT_LIMITS)) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    if (source[key] === null || source[key] === undefined || source[key] === '') continue;
    const value = Number(source[key]);
    if (!Number.isFinite(value)) continue;
    layout[key] = clamp(value, min, max);
  }
  return layout;
}

function resolveDanmakuStyle(values = {}, presetValue, layoutValues = {}) {
  const base = normalizeDanmakuStyle(values);
  const preset = getDanmakuStylePreset(presetValue);
  return normalizeDanmakuStyle({
    ...base,
    ...(preset.style || {}),
    ...normalizeDanmakuStyleLayout(layoutValues),
    visualPreset: preset.id
  });
}

function styleValue(values, key) {
  if (!values || typeof values !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(values, key)) return values[key];
  const camelKey = DANMAKU_STYLE_CAMEL_KEYS[key] || key.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
  return values[camelKey];
}

// Match DanmakuFactory's lower-left SC/guard hierarchy while keeping this renderer's ASS pipeline.
// Reference: https://github.com/hihkm/DanmakuFactory/blob/master/src/AssFile/AssFile.c
const MESSAGE_CARD = {
  maxBodyLines: 3,
  metaFontScale: 0.8,
  animationDuration: 0.25,
  defaultDuration: 5,
  maxDuration: 86400
};

const DANMAKU_DISPLAY_AREAS = {
  quarter: { label: '1/4屏', ratio: 0.25, avoidOverlap: false },
  half: { label: '半屏', ratio: 0.5, avoidOverlap: false },
  'three-quarter': { label: '3/4屏', ratio: 0.75, avoidOverlap: false },
  'no-overlap': { label: '不重叠', ratio: 1, avoidOverlap: true },
  unlimited: { label: '不限', ratio: 1, avoidOverlap: false }
};

function normalizeDanmakuDisplayArea(value) {
  const area = String(value || '').trim();
  return Object.prototype.hasOwnProperty.call(DANMAKU_DISPLAY_AREAS, area) ? area : 'half';
}

function danmakuDisplayAreaLabel(value) {
  return DANMAKU_DISPLAY_AREAS[normalizeDanmakuDisplayArea(value)].label;
}

async function readDanmakuEvents(danmakuPath) {
  const result = await inspectDanmakuFile(danmakuPath, { includeEvents: true });
  return result.events;
}

async function inspectDanmakuFile(danmakuPath, options = {}) {
  const result = { eventCount: 0, durationSec: 0, events: [] };
  if (!danmakuPath) {
    return result;
  }
  const input = fs.createReadStream(danmakuPath, { encoding: 'utf8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) {
        continue;
      }
      result.eventCount += 1;
      try {
        const event = JSON.parse(line);
        const time = getDanmakuEventVideoTime(event);
        if (Number.isFinite(time) && time > result.durationSec) {
          result.durationSec = time;
        }
        if (options.includeEvents) {
          result.events.push(event);
        }
      } catch {
        // Keep the physical event count compatible with the previous scanner.
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  } finally {
    lines.close();
    input.destroy();
  }
  return result;
}

async function ensureDanmakuCss(cssPath) {
  try {
    await fsp.access(cssPath);
  } catch {
    const temporary = temporaryMediaPath(cssPath);
    try {
      await fsp.writeFile(temporary, createDefaultDanmakuCss(), { encoding: 'utf8', mode: 0o660, flag: 'wx' });
      try {
        await fsp.link(temporary, cssPath);
      } catch (error) {
        // Some SMB shares cannot create a hard link. Keep create-only
        // semantics if another task or the user supplied a style meanwhile.
        if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS'].includes(error.code)) throw error;
        await fsp.copyFile(temporary, cssPath, fs.constants.COPYFILE_EXCL);
      }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally {
      await fsp.rm(temporary, { force: true }).catch(() => {});
    }
  }
  return cssPath;
}

async function readDanmakuStyle(cssPath) {
  const raw = await fsp.readFile(cssPath, 'utf8').catch(() => '');
  return normalizeDanmakuStyle(parseCssVariables(raw));
}

function createDefaultDanmakuCss() {
  return `/* BiliRecord2K 弹幕烧录样式。修改后重新生成字幕/烧录即可生效。 */
:root {
  --play-width: 1920;
  --play-height: 1080;
  --font-family: ${DEFAULT_CJK_FONT};
  --danmaku-font-size: 38;
  --danmaku-outline: 2;
  --danmaku-lanes: 8;
  --danmaku-duration: 8;
  --danmaku-top: 36;
  --danmaku-line-height: 46;
  --box-font-size: 29;
  --panel-left: 5;
  --superchat-lanes: 3;
  --superchat-bottom: 1070;
  --superchat-width: 375;
  --superchat-gap: 5;
  --message-duration: 5;
  --gift-lanes: 4;
  --gift-bottom: 922;
  --gift-width: 360;
  --gift-height: 58;
  --gift-area-height: 260;
  --gift-gap: 10;
  --gift-radius: 10;
  --gift-font-size: 22;
  --gift-scroll-duration: 5;
}
`;
}

function parseCssVariables(css) {
  const values = {};
  const pattern = /--([a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let match;
  while ((match = pattern.exec(String(css || '')))) {
    values[match[1]] = match[2].trim();
  }
  return values;
}

function normalizeDanmakuStyle(values = {}) {
  const visualPreset = normalizeDanmakuStylePreset(styleValue(values, 'visual-preset') || values.visualPreset);
  const pickNumber = (key, fallback, min, max, options = {}) => {
    const raw = styleValue(values, key);
    const numeric = Number(raw ?? fallback);
    if (
      visualPreset === DEFAULT_DANMAKU_STYLE_PRESET &&
      options.upgradeLegacyDefault !== undefined &&
      raw !== undefined &&
      Number.isFinite(numeric) &&
      Math.abs(numeric - options.upgradeLegacyDefault) < 0.001
    ) {
      return clamp(fallback, min, max);
    }
    return clamp(numeric, min, max);
  };
  const pickOptionalNumber = (key, min, max) => {
    const raw = styleValue(values, key);
    if (raw === undefined || raw === null || String(raw).trim() === '') return null;
    const numeric = Number(raw);
    return Number.isFinite(numeric) ? clamp(numeric, min, max) : null;
  };
  const fontFamily = String(styleValue(values, 'font-family') || DEFAULT_DANMAKU_STYLE.fontFamily)
    .replace(/["']/g, '')
    .trim();
  return {
    playWidth: pickNumber('play-width', DEFAULT_DANMAKU_STYLE.playWidth, 160, 16384),
    playHeight: pickNumber('play-height', DEFAULT_DANMAKU_STYLE.playHeight, 160, 16384),
    fontFamily: fontFamily || DEFAULT_DANMAKU_STYLE.fontFamily,
    danmakuFontSize: pickNumber('danmaku-font-size', DEFAULT_DANMAKU_STYLE.danmakuFontSize, 12, 96),
    danmakuOutline: pickNumber('danmaku-outline', DEFAULT_DANMAKU_STYLE.danmakuOutline, 0, 8),
    danmakuLanes: Math.round(pickNumber('danmaku-lanes', DEFAULT_DANMAKU_STYLE.danmakuLanes, 1, 24)),
    danmakuDuration: pickNumber('danmaku-duration', DEFAULT_DANMAKU_STYLE.danmakuDuration, 2, 20),
    danmakuTop: pickNumber('danmaku-top', DEFAULT_DANMAKU_STYLE.danmakuTop, 0, 2000),
    danmakuAreaTop: pickOptionalNumber('danmaku-area-top', 0, 4000),
    danmakuAreaBottom: pickOptionalNumber('danmaku-area-bottom', 1, 4000),
    danmakuLineHeight: pickNumber('danmaku-line-height', DEFAULT_DANMAKU_STYLE.danmakuLineHeight, 16, 180),
    boxFontSize: pickNumber('box-font-size', DEFAULT_DANMAKU_STYLE.boxFontSize, 12, 80, {
      upgradeLegacyDefault: LEGACY_DEFAULT_DANMAKU_STYLE.boxFontSize
    }),
    panelLeft: pickNumber('panel-left', DEFAULT_DANMAKU_STYLE.panelLeft, 0, 2000, {
      upgradeLegacyDefault: LEGACY_DEFAULT_DANMAKU_STYLE.panelLeft
    }),
    superChatLanes: Math.round(pickNumber('superchat-lanes', DEFAULT_DANMAKU_STYLE.superChatLanes, 1, 10)),
    superChatBottom: pickNumber('superchat-bottom', DEFAULT_DANMAKU_STYLE.superChatBottom, -4000, 4000, {
      upgradeLegacyDefault: LEGACY_DEFAULT_DANMAKU_STYLE.superChatBottom
    }),
    superChatWidth: pickNumber('superchat-width', DEFAULT_DANMAKU_STYLE.superChatWidth, 220, 1200),
    superChatGap: pickNumber('superchat-gap', DEFAULT_DANMAKU_STYLE.superChatGap, 0, 100),
    messageDuration: pickNumber('message-duration', DEFAULT_DANMAKU_STYLE.messageDuration, 0, 3600),
    giftLanes: Math.round(pickNumber('gift-lanes', DEFAULT_DANMAKU_STYLE.giftLanes, 1, 16)),
    giftBottom: pickNumber('gift-bottom', DEFAULT_DANMAKU_STYLE.giftBottom, 0, 4000, {
      upgradeLegacyDefault: LEGACY_DEFAULT_DANMAKU_STYLE.giftBottom
    }),
    giftWidth: pickNumber('gift-width', DEFAULT_DANMAKU_STYLE.giftWidth, 160, 1200, {
      upgradeLegacyDefault: LEGACY_DEFAULT_DANMAKU_STYLE.giftWidth
    }),
    giftHeight: pickNumber('gift-height', DEFAULT_DANMAKU_STYLE.giftHeight, 20, 120, {
      upgradeLegacyDefault: LEGACY_DEFAULT_DANMAKU_STYLE.giftHeight
    }),
    giftAreaHeight: pickNumber('gift-area-height', DEFAULT_DANMAKU_STYLE.giftAreaHeight, 40, 1000, {
      upgradeLegacyDefault: LEGACY_DEFAULT_DANMAKU_STYLE.giftAreaHeight
    }),
    giftGap: pickNumber('gift-gap', DEFAULT_DANMAKU_STYLE.giftGap, 0, 100, {
      upgradeLegacyDefault: LEGACY_DEFAULT_DANMAKU_STYLE.giftGap
    }),
    giftRadius: pickNumber('gift-radius', DEFAULT_DANMAKU_STYLE.giftRadius, 0, 60, {
      upgradeLegacyDefault: LEGACY_DEFAULT_DANMAKU_STYLE.giftRadius
    }),
    giftFontSize: pickNumber('gift-font-size', DEFAULT_DANMAKU_STYLE.giftFontSize, 10, 60, {
      upgradeLegacyDefault: LEGACY_DEFAULT_DANMAKU_STYLE.giftFontSize
    }),
    giftScrollDuration: pickNumber('gift-scroll-duration', DEFAULT_DANMAKU_STYLE.giftScrollDuration, 2, 20),
    visualPreset
  };
}

function normalizeDanmakuCanvas(videoInfo) {
  const width = Math.round(Number(videoInfo?.width || 0));
  const height = Math.round(Number(videoInfo?.height || 0));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 160 || height < 160 || width > 16384 || height > 16384) {
    return null;
  }
  return { width, height };
}

function scaleDanmakuMetric(value, scale) {
  return Math.round(Math.max(0, Number(value) || 0) * scale * 100) / 100;
}

// Layout values are stored against the established 1920x1080-style canvas.
// Rebase them by pixel area, then anchor bottom controls from the bottom edge.
// This preserves the existing landscape look at 2K/4K while keeping portrait
// overlays legible and inside the real video frame instead of stretching a
// landscape ASS canvas across it.
function adaptDanmakuStyleToVideo(styleValue = {}, videoInfo) {
  const style = normalizeDanmakuStyle(styleValue);
  const canvas = normalizeDanmakuCanvas(videoInfo);
  if (!canvas) {
    return style;
  }
  const baseWidth = Math.max(1, Number(style.playWidth) || DEFAULT_DANMAKU_STYLE.playWidth);
  const baseHeight = Math.max(1, Number(style.playHeight) || DEFAULT_DANMAKU_STYLE.playHeight);
  const scale = Math.sqrt((canvas.width * canvas.height) / (baseWidth * baseHeight));
  const panelLeft = clamp(scaleDanmakuMetric(style.panelLeft, scale), 0, canvas.width);
  const rightMargin = Math.max(8, scaleDanmakuMetric(12, scale));
  const maximumPanelWidth = Math.max(1, canvas.width - panelLeft - rightMargin);
  const minimumPanelWidth = Math.min(220, maximumPanelWidth);
  const superChatWidth = clamp(
    Math.max(minimumPanelWidth, scaleDanmakuMetric(style.superChatWidth, scale)),
    1,
    maximumPanelWidth
  );
  const anchorFromBottom = (value) =>
    clamp(canvas.height - (baseHeight - (Number(value) || 0)) * scale, 0, canvas.height);
  const giftWidth = clamp(scaleDanmakuMetric(style.giftWidth, scale), 1, maximumPanelWidth);
  const scaleOptional = (value) => value !== null && value !== undefined && String(value).trim() !== '' && Number.isFinite(Number(value))
    ? scaleDanmakuMetric(value, scale)
    : null;

  return {
    ...style,
    playWidth: canvas.width,
    playHeight: canvas.height,
    danmakuFontSize: scaleDanmakuMetric(style.danmakuFontSize, scale),
    danmakuOutline: scaleDanmakuMetric(style.danmakuOutline, scale),
    danmakuTop: scaleDanmakuMetric(style.danmakuTop, scale),
    danmakuAreaTop: scaleOptional(style.danmakuAreaTop),
    danmakuAreaBottom: scaleOptional(style.danmakuAreaBottom),
    danmakuLineHeight: Math.max(1, scaleDanmakuMetric(style.danmakuLineHeight, scale)),
    boxFontSize: scaleDanmakuMetric(style.boxFontSize, scale),
    panelLeft,
    superChatBottom: anchorFromBottom(style.superChatBottom),
    superChatWidth,
    superChatGap: scaleDanmakuMetric(style.superChatGap, scale),
    giftBottom: anchorFromBottom(style.giftBottom),
    giftWidth,
    giftHeight: Math.max(1, scaleDanmakuMetric(style.giftHeight, scale)),
    giftAreaHeight: Math.max(1, scaleDanmakuMetric(style.giftAreaHeight, scale)),
    giftGap: scaleDanmakuMetric(style.giftGap, scale),
    giftRadius: scaleDanmakuMetric(style.giftRadius, scale),
    giftFontSize: scaleDanmakuMetric(style.giftFontSize, scale)
  };
}

function prepareAssEvents(events, options = {}) {
  const overlayMode = normalizeBurnOverlayMode(options.overlayMode);
  const startTime = Number(options.startTime);
  const endTime = Number(options.endTime);
  const hasStart = Number.isFinite(startTime);
  const hasEnd = Number.isFinite(endTime);
  return [...events]
    .filter((event) => {
      if (isEmptyGuardToast(event)) return false;
      if (overlayMode === 'danmaku' && event.type !== 'danmaku') {
        return false;
      }
      if (!['danmaku', 'superchat', 'gift', 'guard'].includes(event.type)) {
        return false;
      }
      const eventStart = getDanmakuEventVideoTime(event);
      const eventEnd = eventStart + getDanmakuEventDuration(event, {
        messageDuration: options.messageDuration
      });
      if (hasStart && eventEnd < startTime) {
        return false;
      }
      if (hasEnd && eventStart > endTime) {
        return false;
      }
      return true;
    })
    .map((event) => {
      const videoTime = options.shiftTime && hasStart
        ? Math.max(0, getDanmakuEventVideoTime(event) - startTime)
        : getDanmakuEventVideoTime(event);
      return { ...event, videoTime, time: videoTime };
    })
    .sort((a, b) => getDanmakuEventVideoTime(a) - getDanmakuEventVideoTime(b));
}

function getDanmakuEventDuration(event, options = {}) {
  if (event.type === 'danmaku') {
    const configuredDuration = Number(options.danmakuDuration);
    if (Number.isFinite(configuredDuration) && configuredDuration > 0) {
      return clamp(configuredDuration, 0.01, MESSAGE_CARD.maxDuration);
    }
    return 8;
  }
  if (['gift', 'superchat', 'guard'].includes(event.type)) {
    const eventOverride = Number(event.cardDuration);
    if (Number.isFinite(eventOverride) && eventOverride > 0) {
      return clamp(eventOverride, 0.01, MESSAGE_CARD.maxDuration);
    }
    const globalOverride = Number(options.messageDuration);
    if (Number.isFinite(globalOverride) && globalOverride > 0) {
      return clamp(globalOverride, 0.01, MESSAGE_CARD.maxDuration);
    }
    return clamp(Number(event.duration) || MESSAGE_CARD.defaultDuration, 0.01, MESSAGE_CARD.maxDuration);
  }
  return MESSAGE_CARD.defaultDuration;
}

function resolveGiftTotalPrice(event) {
  const explicit = Number(event.totalPrice || 0);
  if (Number.isFinite(explicit) && explicit > 0) {
    return explicit;
  }
  const unit = Number(event.unitPrice ?? event.price ?? 0);
  const count = Number(event.count || 1);
  return Number.isFinite(unit) && unit > 0 ? unit * Math.max(1, count) : 0;
}

function resolveAssRenderContext(events, options = {}) {
  const overlayMode = normalizeBurnOverlayMode(options.overlayMode);
  const danmakuArea = normalizeDanmakuDisplayArea(options.danmakuArea);
  const baseStyle =
    Object.prototype.hasOwnProperty.call(options, 'stylePreset') || Object.prototype.hasOwnProperty.call(options, 'styleLayout')
      ? resolveDanmakuStyle(options.style, options.stylePreset, options.styleLayout)
      : normalizeDanmakuStyle(options.style);
  let style = adaptDanmakuStyleToVideo(baseStyle, options.videoInfo);
  if (visualPresetFromStyle(style) !== DEFAULT_DANMAKU_STYLE_PRESET) {
    // Side cards and their avatar layer use the same selected display bounds
    // as Scene Graph. Otherwise ASS anchors the stack near the bottom of the
    // whole canvas while CUDA anchors it inside the selected quarter/half.
    const bounds = getDanmakuLayoutMetrics(style, danmakuArea);
    style = { ...style, danmakuAreaTop: bounds.top, danmakuAreaBottom: bounds.bottom,
      superChatBottom: bounds.bottom };
  }
  const sorted = prepareAssEvents(events, {
    overlayMode,
    startTime: options.startTime,
    endTime: options.endTime,
    shiftTime: options.shiftTime,
    messageDuration: style.messageDuration,
    danmakuDuration: style.danmakuDuration
  });
  return { overlayMode, danmakuArea, style, sorted };
}

function createAss(events, options = {}) {
  if (options.renderEmojiImages) events = events.map(event => maskEmojiText(event, event._emojiAssets || options.emojiAssets));
  const { overlayMode, danmakuArea, style, sorted } = resolveAssRenderContext(events, options);
  const lines = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    `PlayResX: ${style.playWidth}`,
    `PlayResY: ${style.playHeight}`,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Danmaku,${style.fontFamily},${style.danmakuFontSize},&H00FFFFFF,&H000000FF,&H96000000,&H64000000,0,0,0,0,100,100,0,0,1,${style.danmakuOutline},0,7,20,20,20,1`,
    `Style: BoxText,${style.fontFamily},${style.boxFontSize},&H00FFFFFF,&H000000FF,&H32000000,&H00000000,0,0,0,0,100,100,0,0,1,1,0,7,0,0,0,1`,
    'Style: Shape,Arial,24,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ];

  const visualPreset = visualPresetFromStyle(style);
  if (visualPreset === DEFAULT_DANMAKU_STYLE_PRESET) {
    const danmakuLayout = getDanmakuLayoutMetrics(style, danmakuArea);
    const danmakuRows = Array(danmakuLayout.lanes).fill(0);
    const rollingDanmakuRows = Array(danmakuLayout.lanes).fill(null);

    for (const event of sorted) {
      if (event.type !== 'danmaku') continue;
      const lane = danmakuLayout.avoidOverlap
        ? (() => {
            const duration = getRollingDanmakuDuration(event, style);
            return { ...chooseLaneWithoutOverlap(danmakuRows, getDanmakuEventVideoTime(event), duration), duration };
          })()
        : chooseRollingDanmakuLane(rollingDanmakuRows, event, style);
      const y = danmakuLayout.top + lane.row * style.danmakuLineHeight;
      for (const line of renderRollingDanmaku(event, style, lane.start, y, lane.duration)) {
        lines.push(line);
      }
    }

    if (overlayMode === 'danmaku-gift') {
      // A busy multi-hour stream can produce far more lines than V8 accepts as
      // one function-call argument list. Append them one by one instead of using
      // `push(...messageLines)`, which otherwise throws RangeError here.
      for (const line of renderMessageStack(sorted.filter((event) => event.type !== 'danmaku'), style)) {
        lines.push(line);
      }
    }
  } else {
    // The alternate presets are a fixed side conversation stream. They are
    // deliberately not variations of the legacy rolling danmaku renderer.
    for (const line of renderMessageStack(sorted, style, { includeDanmaku: true, sideStream: true })) {
      lines.push(line);
    }
  }

  return `${lines.join('\n')}\n`;
}

// Raster headshots cannot be embedded in ASS.  Keep the placement calculation
// beside the ASS renderer so the optional FFmpeg alpha layer can use the exact
// same queue motion, source canvas and circular avatar bounds.
function createAvatarOverlayPlan(events, options = {}) {
  const { style, sorted } = resolveAssRenderContext(events, options);
  const visualPreset = visualPresetFromStyle(style);
  const configuredMaxEntries = Number(options.maxEntries);
  const maxEntries = Number.isFinite(configuredMaxEntries)
    ? Math.max(0, Math.floor(configuredMaxEntries))
    : Number.MAX_SAFE_INTEGER;
  // One FFmpeg overlay coordinate expression is a nested if-chain. Keep the
  // public worker option bounded as well, so an older caller cannot recreate
  // an expression that the FFmpeg evaluator rejects.
  const maxSegmentsPerEntry = Math.floor(clamp(options.maxSegmentsPerEntry ?? 32, 1, 32));
  const panelLeft = Math.max(0, Number(style.panelLeft) || 0);
  const panelWidth = Math.max(1, Number(style.superChatWidth) || DEFAULT_DANMAKU_STYLE.superChatWidth);
  const panelHeight = Math.max(1, Number(style.superChatBottom) || DEFAULT_DANMAKU_STYLE.superChatBottom);
  const plan = {
    visualPreset,
    panel: { left: panelLeft, width: panelWidth, height: panelHeight },
    eventCount: sorted.length,
    candidateCount: 0,
    truncated: false,
    entries: []
  };

  // The minimal preset intentionally has a small status dot rather than an
  // avatar frame, and the legacy preset is plain rolling danmaku.
  if (!['h5-card', 'bubble'].includes(visualPreset) || maxEntries < 1) {
    return plan;
  }

  const timeline = createMessageTimeline(sorted, style, { includeDanmaku: true, sideStream: true });
  const candidates = [];
  // A user can appear many times in one recording.  Collect all occurrences
  // first, then pack only non-overlapping motion segments into the same
  // FFmpeg layer.  The same bitmap may be visible in several cards at once;
  // putting those overlapping occurrences in one layer would make one image
  // try to occupy several positions and would also produce an enormous,
  // invalid coordinate expression.
  const segmentsByAvatar = new Map();
  for (const item of timeline.items) {
    for (const segment of item.segments || []) {
      const event = segment.event || item.event || {};
      const avatarUrl = normalizeAvatarUrl(event.avatarUrl, item.event?.avatarUrl);
      const uid = Math.floor(Number(event.uid || item.event?.uid || 0));
      const placement = getSideAvatarPlacement(event, style, segment);
      if (!placement || (!avatarUrl && (!Number.isSafeInteger(uid) || uid <= 0))) {
        continue;
      }
      const sourceKey = avatarUrl || `uid:${uid}`;
      const key = `${sourceKey}|${Math.round(placement.innerSize * 100)}`;
      if (!segmentsByAvatar.has(key)) {
        segmentsByAvatar.set(key, {
          avatarUrl,
          uid: Number.isSafeInteger(uid) && uid > 0 ? uid : 0,
          size: placement.innerSize,
          segments: []
        });
      }
      segmentsByAvatar.get(key).segments.push({
        start: segment.start,
        end: segment.end,
        x1: placement.innerX1,
        x2: placement.innerX2,
        y1: placement.innerY1,
        y2: placement.innerY2
      });
    }
  }
  for (const source of segmentsByAvatar.values()) {
    const sourceEntries = [];
    const orderedSegments = [...source.segments].sort(
      (left, right) => left.start - right.start || left.end - right.end
    );
    for (const segment of orderedSegments) {
      // Greedy interval packing keeps simultaneous cards on separate layers,
      // while sequential appearances still share the already-rendered image.
      let entry = sourceEntries.find(
        (candidate) =>
          candidate.segments.length < maxSegmentsPerEntry &&
          segment.start >= candidate.lastEnd - 0.0001
      );
      if (!entry) {
        entry = {
          id: `avatar-${candidates.length + 1}`,
          avatarUrl: source.avatarUrl,
          uid: source.uid,
          size: source.size,
          start: segment.start,
          lastEnd: Number.NEGATIVE_INFINITY,
          segments: []
        };
        sourceEntries.push(entry);
        candidates.push(entry);
      }
      entry.segments.push(segment);
      entry.lastEnd = Math.max(entry.lastEnd, segment.end);
    }
  }
  for (const entry of candidates) {
    delete entry.lastEnd;
  }
  plan.candidateCount = candidates.length;
  if (candidates.length <= maxEntries) {
    plan.entries = candidates;
    return plan;
  }
  // A whole stream can contain thousands of side cards. Selecting across the
  // timeline instead of keeping only the first few gives the transparent
  // layer useful coverage from the beginning through the end of a recording.
  plan.truncated = true;
  for (let index = 0; index < maxEntries; index += 1) {
    const sourceIndex =
      maxEntries === 1 ? 0 : Math.round((index * (candidates.length - 1)) / (maxEntries - 1));
    plan.entries.push(candidates[sourceIndex]);
  }
  return plan;
}

function renderRollingDanmaku(event, style, start, y, duration) {
  const color = assColorFromRgb(event.color || 0xffffff);
  return [
    dialogue(
      1,
      start,
      start + duration,
      'Danmaku',
      `{\\1c${color}\\move(${style.playWidth + 60},${y},-${estimateTextWidth(event.text, style.danmakuFontSize, event.emojiTokens)},${y})}${assEscape(
        event.text
      , event.emojiTokens, style.danmakuFontSize)}`
    )
  ];
}

function rollingDanmakuVariation(event) {
  const source = `${event?.uid || ''}|${event?.user || ''}|${event?.text || ''}|${getDanmakuEventVideoTime(event).toFixed(3)}`;
  let hash = 2166136261;
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  // Keep a small deterministic spread around the selected speed. It prevents
  // a wall of perfectly synchronized messages while making repeat exports
  // stable and predictable.
  return [0.92, 0.96, 1, 1.04, 1.08][Math.abs(hash) % 5];
}

function getRollingDanmakuDuration(event, style) {
  const base = clamp(Number(style?.danmakuDuration) || DEFAULT_DANMAKU_STYLE.danmakuDuration, 2, 20);
  return Math.round(clamp(base * rollingDanmakuVariation(event), 2, 20) * 100) / 100;
}

function chooseRollingDanmakuLane(lanes, event, style) {
  const requestedStart = getDanmakuEventVideoTime(event);
  const duration = getRollingDanmakuDuration(event, style);
  const textWidth = Math.max(1, estimateTextWidth(event.text, style.danmakuFontSize, event.emojiTokens));
  const travelDistance = Math.max(1, Number(style.playWidth) || DEFAULT_DANMAKU_STYLE.playWidth) + 60 + textWidth;
  const velocity = travelDistance / duration;
  let best = { row: 0, start: requestedStart, duration, score: Number.POSITIVE_INFINITY };

  for (let row = 0; row < lanes.length; row += 1) {
    const previous = lanes[row];
    let start = requestedStart;
    if (previous) {
      // A new message can enter as soon as the prior message's trailing edge
      // clears the right edge. If it would travel faster and catch up, wait
      // until the prior one has left the screen instead.
      const priorEntryClearAt =
        previous.start + (previous.duration * previous.textWidth) / previous.travelDistance;
      start = velocity <= previous.velocity + 0.001
        ? Math.max(start, priorEntryClearAt)
        : Math.max(start, previous.start + previous.duration);
    }
    if (start < best.score - 0.0001) {
      best = { row, start, duration, score: start };
    }
  }

  lanes[best.row] = { start: best.start, duration, textWidth, travelDistance, velocity };
  return { row: best.row, start: best.start, duration: best.duration };
}

function createMessageItems(events, style, options = {}) {
  const items = [];
  const liveGiftByKey = new Map();
  const includeDanmaku = options.includeDanmaku === true;
  const sorted = [...events].sort((a, b) => getDanmakuEventVideoTime(a) - getDanmakuEventVideoTime(b));

  for (const sourceEvent of sorted) {
    if (!['gift', 'superchat', 'guard'].includes(sourceEvent.type) && !(includeDanmaku && sourceEvent.type === 'danmaku')) {
      continue;
    }
    const time = getDanmakuEventVideoTime(sourceEvent);
    const duration =
      sourceEvent.type === 'danmaku'
        ? Math.max(2, Number(style.danmakuDuration) || DEFAULT_DANMAKU_STYLE.danmakuDuration)
        : getDanmakuEventDuration(sourceEvent, { messageDuration: style.messageDuration });
    if (sourceEvent.type === 'gift') {
      const key = `${sourceEvent.uid || sourceEvent.user || ''}|${sourceEvent.giftName || ''}`;
      const previous = liveGiftByKey.get(key);
      if (previous && time <= previous.end + 0.0001) {
        const lastVersion = previous.versions[previous.versions.length - 1].event;
        const count = Math.max(1, Number(lastVersion.count) || 1) + Math.max(1, Number(sourceEvent.count) || 1);
        const versionEvent = {
          ...sourceEvent,
          time,
          count,
          comboCount: Math.max(1, Number(lastVersion.comboCount) || 1) + 1,
          totalPrice: resolveGiftTotalPrice(lastVersion) + resolveGiftTotalPrice(sourceEvent)
        };
        const lastVersionTime = previous.versions[previous.versions.length - 1].time;
        if (Math.abs(lastVersionTime - time) < 0.0001) {
          previous.versions[previous.versions.length - 1] = { time, event: versionEvent };
        } else {
          previous.versions.push({ time, event: versionEvent });
        }
        previous.event = versionEvent;
        previous.end = Math.max(previous.end, time + duration);
        const versionMetrics = getMessageItemMetrics(versionEvent, style, options);
        previous.height = Math.max(Number(previous.height) || 0, versionMetrics.height);
        previous.width = Math.max(Number(previous.width) || 0, versionMetrics.width);
        continue;
      }
    }

    const event = {
      ...sourceEvent,
      time,
      count: Math.max(1, Number(sourceEvent.count) || 1),
      comboCount: 1,
      totalPrice: resolveGiftTotalPrice(sourceEvent)
    };
    const metrics = getMessageItemMetrics(event, style, options);
    const item = {
      id: `message-${items.length}`,
      order: items.length,
      type: event.type,
      start: time,
      end: time + duration,
      height: metrics.height,
      width: metrics.width,
      event,
      versions: [{ time, event }]
    };
    items.push(item);
    if (event.type === 'gift') {
      const key = `${event.uid || event.user || ''}|${event.giftName || ''}`;
      liveGiftByKey.set(key, item);
    }
  }

  return items;
}

function getMessageItemMetrics(event, style, options = {}) {
  if (options.sideStream === true) {
    if (event.type === 'danmaku') {
      return visualPresetFromStyle(style) === 'minimal'
        ? getMinimalSideChatMetrics(style, event.text, event.emojiTokens)
        : getSideChatMetrics(style, event.text, event.emojiTokens);
    }
    return visualPresetFromStyle(style) === 'minimal'
      ? getMinimalSideInteractionMetrics(style, event)
      : getSideInteractionCardMetrics(style, event);
  }
  if (event.type === 'superchat') {
    return getMessageCardMetrics(style, event.text);
  }
  if (event.type === 'guard') {
    return getGuardCardMetrics(style);
  }
  if (event.type === 'gift') {
    return getGiftCardMetrics(style, event);
  }
  return getSideChatMetrics(style, event.text, event.emojiTokens);
}

function createMessageTimeline(events, styleValues = {}, options = {}) {
  const baseStyle = Object.prototype.hasOwnProperty.call(styleValues, 'playWidth')
    ? { ...DEFAULT_DANMAKU_STYLE, ...styleValues }
    : normalizeDanmakuStyle(styleValues);
  const style = baseStyle.danmakuAreaBottom !== null && baseStyle.danmakuAreaBottom !== undefined && Number.isFinite(Number(baseStyle.danmakuAreaBottom))
    ? { ...baseStyle, superChatBottom: Number(baseStyle.danmakuAreaBottom) }
    : baseStyle;
  const items = createMessageItems(events, style, options);
  if (options.sideStream === true) {
    return createPersistentSideStreamTimeline(items, style, options);
  }
  return createTimedMessageTimeline(items, style, options);
}

function createTimedMessageTimeline(items, style, options = {}) {
  const boundaries = new Map();
  const addBoundary = (time, kind, item) => {
    if (!boundaries.has(time)) {
      boundaries.set(time, { time, starts: [], ends: [] });
    }
    boundaries.get(time)[kind].push(item);
  };
  for (const item of items) {
    addBoundary(item.start, 'starts', item);
    addBoundary(item.end, 'ends', item);
  }

  const active = new Map();
  const changesById = new Map(items.map((item) => [item.id, []]));
  const orderedBoundaries = [...boundaries.values()].sort((a, b) => a.time - b.time);
  for (const boundary of orderedBoundaries) {
    const before = layoutMessageItems([...active.values()], style);
    for (const item of boundary.ends) {
      active.delete(item.id);
    }
    for (const item of boundary.starts) {
      active.set(item.id, item);
    }
    const after = layoutMessageItems([...active.values()], style);
    const startedIds = new Set(boundary.starts.map((item) => item.id));
    for (const item of active.values()) {
      const toY = after.get(item.id);
      if (startedIds.has(item.id)) {
        changesById.get(item.id).push({
          time: boundary.time,
          fromY: style.superChatBottom,
          toY,
          reason: 'entry'
        });
        continue;
      }
      const fromY = before.get(item.id);
      if (Number.isFinite(fromY) && Math.abs(fromY - toY) > 0.001) {
        changesById.get(item.id).push({
          time: boundary.time,
          fromY,
          toY,
          reason: boundary.starts.length ? 'push' : 'reflow'
        });
      }
    }
  }

  for (const item of items) {
    item.changes = changesById.get(item.id);
    item.segments = buildMessageMotionSegments(item, item.changes, style, options);
  }
  return { style, items };
}

function createPersistentSideStreamTimeline(items, style, options = {}) {
  const startsByTime = new Map();
  const addStart = (time, item) => {
    if (!startsByTime.has(time)) startsByTime.set(time, []);
    startsByTime.get(time).push(item);
  };
  for (const item of items) {
    // Side-stream entries leave only when newer entries push them out of the
    // clipped queue. A long finite end keeps the final visible queue on screen
    // instead of making it vanish after the old five-second card timeout.
    item.end = item.start + MESSAGE_CARD.maxDuration;
    addStart(item.start, item);
  }

  const active = new Map();
  const changesById = new Map(items.map((item) => [item.id, []]));
  const animationDuration = MESSAGE_CARD.animationDuration;
  const orderedStarts = [...startsByTime.entries()].sort(([left], [right]) => left - right);
  for (const [time, starts] of orderedStarts) {
    // An item which was already pushed entirely past the upper clip edge does
    // not take part in later layout passes. Removing the oldest item cannot
    // pull remaining entries down, so there is intentionally no timed reflow.
    for (const item of [...active.values()]) {
      if (item.end <= time + 0.0001) active.delete(item.id);
    }

    const before = layoutMessageItems([...active.values()], style);
    for (const item of starts) active.set(item.id, item);
    const after = layoutMessageItems([...active.values()], style);
    const startedIds = new Set(starts.map((item) => item.id));
    for (const item of active.values()) {
      const toY = after.get(item.id);
      if (startedIds.has(item.id)) {
        changesById.get(item.id).push({
          time,
          fromY: style.superChatBottom,
          toY,
          reason: 'entry'
        });
        continue;
      }
      const fromY = before.get(item.id);
      if (Number.isFinite(fromY) && Math.abs(fromY - toY) > 0.001) {
        changesById.get(item.id).push({
          time,
          fromY,
          toY,
          reason: 'push'
        });
      }
    }

    for (const item of active.values()) {
      const top = after.get(item.id);
      if (Number.isFinite(top) && top + item.height <= 0) {
        item.end = Math.min(item.end, time + animationDuration);
      }
    }
  }

  for (const item of items) {
    item.changes = changesById.get(item.id);
    item.segments = buildMessageMotionSegments(item, item.changes, style, options);
  }
  return { style, items };
}

function layoutMessageItems(items, style) {
  const positions = new Map();
  const gap = Math.max(0, Number(style.superChatGap) || 0);
  let cursor = Number(style.superChatBottom) || DEFAULT_DANMAKU_STYLE.superChatBottom;
  const ordered = [...items].sort((a, b) => a.start - b.start || a.order - b.order);
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const item = ordered[index];
    cursor -= item.height;
    positions.set(item.id, cursor);
    cursor -= gap;
  }
  return positions;
}

function buildMessageMotionSegments(item, changes, style, options = {}) {
  if (!changes.length || item.end <= item.start) {
    return [];
  }
  const animationDuration = MESSAGE_CARD.animationDuration;
  const first = changes[0];
  let cursor = item.start;
  let state = {
    start: first.time,
    end: first.time + animationDuration,
    fromY: first.fromY,
    toY: first.toY
  };
  const ySegments = [];
  const stateY = (time) => {
    if (time <= state.start) return state.fromY;
    if (time >= state.end) return state.toY;
    return state.fromY + ((state.toY - state.fromY) * (time - state.start)) / (state.end - state.start);
  };
  const appendUntil = (limit) => {
    const safeLimit = Math.min(limit, item.end);
    if (safeLimit <= cursor) return;
    if (cursor < state.end) {
      const movingEnd = Math.min(safeLimit, state.end);
      ySegments.push({ start: cursor, end: movingEnd, y1: stateY(cursor), y2: stateY(movingEnd) });
      cursor = movingEnd;
    }
    if (cursor < safeLimit) {
      ySegments.push({ start: cursor, end: safeLimit, y1: state.toY, y2: state.toY });
      cursor = safeLimit;
    }
  };

  for (const change of changes.slice(1)) {
    appendUntil(change.time);
    const currentY = stateY(change.time);
    state = {
      start: change.time,
      end: change.time + animationDuration,
      fromY: currentY,
      toY: change.toY
    };
  }
  appendUntil(item.end);

  const splitTimes = [
    ...item.versions.slice(1).map((version) => version.time),
    Math.max(item.start, item.end - animationDuration)
  ];
  const splitSegments = splitMotionSegments(ySegments, splitTimes);
  const exitStart = Math.max(item.start, item.end - animationDuration);
  const panelLeft = Number(style.panelLeft) || 0;
  const exitWidth = Math.max(1, Number(item.width) || Number(style.superChatWidth) || DEFAULT_DANMAKU_STYLE.superChatWidth);
  const xAt = (time) => {
    if (options.sideStream === true) return panelLeft;
    if (time <= exitStart) return panelLeft;
    if (time >= item.end) return panelLeft - exitWidth;
    return panelLeft - (exitWidth * (time - exitStart)) / (item.end - exitStart);
  };
  return splitSegments.map((segment) => ({
    ...segment,
    x1: xAt(segment.start),
    x2: xAt(segment.end),
    event: messageVersionAt(item, segment.start),
    sideStream: options.sideStream === true
  }));
}

function splitMotionSegments(segments, splitTimes) {
  const output = [];
  for (const segment of segments) {
    const cuts = splitTimes
      .filter((time) => time > segment.start + 0.0001 && time < segment.end - 0.0001)
      .sort((a, b) => a - b);
    const points = [segment.start, ...cuts, segment.end];
    for (let index = 0; index < points.length - 1; index += 1) {
      const start = points[index];
      const end = points[index + 1];
      const ratioAt = (time) => (segment.end === segment.start ? 1 : (time - segment.start) / (segment.end - segment.start));
      output.push({
        start,
        end,
        y1: segment.y1 + (segment.y2 - segment.y1) * ratioAt(start),
        y2: segment.y1 + (segment.y2 - segment.y1) * ratioAt(end)
      });
    }
  }
  return output;
}

function messageVersionAt(item, time) {
  let event = item.versions[0].event;
  for (const version of item.versions) {
    if (version.time > time + 0.0001) break;
    event = version.event;
  }
  return event;
}

function renderMessageStack(events, style, options = {}) {
  const timeline = createMessageTimeline(events, style, options);
  const sideStream = options.sideStream === true;
  const clip = {
    x1: style.panelLeft,
    y1: style.danmakuAreaTop !== null && style.danmakuAreaTop !== undefined && Number.isFinite(Number(style.danmakuAreaTop)) ? Number(style.danmakuAreaTop) : 0,
    x2: style.panelLeft + style.superChatWidth,
    y2: style.danmakuAreaBottom !== null && style.danmakuAreaBottom !== undefined && Number.isFinite(Number(style.danmakuAreaBottom)) ? Number(style.danmakuAreaBottom) : style.superChatBottom
  };
  const lines = [];
  for (const item of timeline.items) {
    for (const segment of item.segments) {
      if (segment.end - segment.start < 0.001) continue;
      if (sideStream) {
        if (item.type === 'danmaku') {
          lines.push(...renderSideChatSegment(segment.event, style, segment, clip));
        } else {
          lines.push(...renderSideInteractionCardSegment(segment.event, style, segment, clip));
        }
        continue;
      }
      if (item.type === 'superchat') {
        lines.push(...renderSuperChatCardSegment(segment.event, style, segment, clip));
      } else if (item.type === 'guard') {
        lines.push(...renderGuardCardSegment(segment.event, style, segment, clip));
      } else {
        lines.push(...renderGiftCardSegment(segment.event, style, segment, clip));
      }
    }
  }
  return lines;
}

function segmentPositionTag(segment, offsetX = 0, offsetY = 0) {
  const x1 = segment.x1 + offsetX;
  const y1 = segment.y1 + offsetY;
  const x2 = segment.x2 + offsetX;
  const y2 = segment.y2 + offsetY;
  if (Math.abs(x1 - x2) < 0.001 && Math.abs(y1 - y2) < 0.001) {
    return `\\pos(${assNumber(x1)},${assNumber(y1)})`;
  }
  return `\\move(${assNumber(x1)},${assNumber(y1)},${assNumber(x2)},${assNumber(y2)})`;
}

function segmentShapeOptions(segment, clip, offsetX = 0, offsetY = 0, corners) {
  const x1 = segment.x1 + offsetX;
  const y1 = segment.y1 + offsetY;
  const x2 = segment.x2 + offsetX;
  const y2 = segment.y2 + offsetY;
  return {
    clip,
    fade: false,
    corners,
    move:
      Math.abs(x1 - x2) < 0.001 && Math.abs(y1 - y2) < 0.001
        ? undefined
        : { x1, y1, x2, y2 }
  };
}

function getSideChatMetrics(style, text, tokens) {
  const showMeta = visualPresetFromStyle(style) === 'h5-card';
  const fontSize = Math.max(16, Math.floor((Number(style.boxFontSize) || DEFAULT_DANMAKU_STYLE.boxFontSize) * 0.92));
  const width = Math.max(220, Number(style.superChatWidth) || DEFAULT_DANMAKU_STYLE.superChatWidth);
  const avatarSize = Math.max(28, Math.round(fontSize * 1.42));
  const avatarGap = Math.max(6, Math.round(fontSize * 0.28));
  const contentWidth = Math.max(fontSize * 4, width - avatarSize - avatarGap);
  const metaFontSize = Math.max(12, Math.floor(fontSize * 0.57));
  const paddingX = Math.max(8, Math.round(fontSize * 0.38));
  const paddingY = Math.max(5, Math.round(fontSize * 0.28));
  const textWidth = Math.max(fontSize * 3, contentWidth - paddingX * 2);
  const wrappedLines = wrapTextToWidthLines(text, textWidth, fontSize / 1.22, 2, tokens, 1.22);
  const lineHeight = Math.max(fontSize, Math.round(fontSize * 1.13));
  const bubbleHeight = Math.max(lineHeight + paddingY * 2, wrappedLines.length * lineHeight + paddingY * 2);
  const bubbleWidth = Math.min(
    contentWidth,
    Math.max(
      fontSize * 3,
      ...wrappedLines.map((line) => estimateTextWidth(line, fontSize / 1.22, tokens, 1.22) + paddingX * 2)
    )
  );
  const metaHeight = showMeta ? metaFontSize + Math.max(3, Math.round(fontSize * 0.12)) : 0;
  const bubbleTop = showMeta ? metaHeight + Math.max(2, Math.round(fontSize * 0.12)) : 0;
  return {
    width,
    height: Math.max(avatarSize, bubbleTop + bubbleHeight),
    avatarSize,
    avatarGap,
    contentX: avatarSize + avatarGap,
    contentWidth,
    metaFontSize,
    metaHeight,
    bubbleTop,
    bubbleHeight,
    bubbleWidth,
    paddingX,
    paddingY,
    fontSize,
    textWidth,
    wrappedText: (wrappedLines.length ? wrappedLines : ['']).join('\\N')
  };
}

function getMinimalSideChatMetrics(style, text, tokens) {
  const fontSize = Math.max(14, Math.floor((Number(style.boxFontSize) || DEFAULT_DANMAKU_STYLE.boxFontSize) * 0.72));
  const width = Math.max(220, Number(style.superChatWidth) || DEFAULT_DANMAKU_STYLE.superChatWidth);
  const dotSize = Math.max(8, Math.round(fontSize * 0.55));
  const gap = Math.max(5, Math.round(fontSize * 0.34));
  const textWidth = Math.max(fontSize * 4, width - dotSize - gap);
  return {
    width,
    height: Math.max(dotSize, Math.round(fontSize * 1.25)),
    dotSize,
    gap,
    fontSize,
    textWidth,
    text: truncateTextToWidth(text, textWidth, fontSize / 1.22, tokens, 1.22)
  };
}

function getSideInteractionCardMetrics(style, event = {}) {
  const fontSize = Math.max(16, Math.floor((Number(style.boxFontSize) || DEFAULT_DANMAKU_STYLE.boxFontSize) * (event.type === 'superchat' ? 1.08 : 0.86)));
  const width = getSideInteractionCardWidth(style, event);
  const padding = Math.max(8, Math.round(fontSize * 0.42));
  const avatarSize = Math.max(28, Math.round(fontSize * 1.36));
  const avatarGap = Math.max(6, Math.round(fontSize * 0.3));
  const metaFontSize = Math.max(12, Math.floor(fontSize * (event.type === 'superchat' ? 0.82 : 0.66)));
  const contentX = padding + avatarSize + avatarGap;
  const priceReserve = Math.max(fontSize * 3.8, 78);
  const bodyWidth = Math.max(1, width - contentX - padding);
  if (event.type === 'superchat') {
    const price = sideInteractionPrice(event);
    const priceWidth = price ? Math.max(72, estimateTextWidth(price, metaFontSize) + metaFontSize * 1.2) : 0;
    const priceHeight = metaFontSize + padding;
    const priceStacked = Boolean(price) && bodyWidth - priceWidth - avatarGap < fontSize * 3;
    const nameY = padding;
    const priceY = priceStacked ? padding + avatarSize + avatarGap : padding + (avatarSize - priceHeight) / 2;
    const headerHeight = Math.max(avatarSize + padding * 2, priceY + priceHeight + padding);
    const detailWidth = Math.max(1, width - padding * 2);
    const detailLines = wrapTextToWidthLines(event.text, detailWidth, fontSize / 1.22, 64, event.emojiTokens, 1.22);
    const height = Math.ceil(headerHeight + Math.max(1, detailLines.length) * fontSize * 1.13 + padding);
    return {
      width, height, radius: getCardRadius(style, fontSize, width, height), padding,
      avatarSize, avatarGap, contentX, fontSize, metaFontSize, detailLines,
      textY: nameY, nameHeight: avatarSize, detailFontSize: fontSize, detailWeight: 700, detailX: padding, detailY: headerHeight,
      priceWidth, priceX: priceStacked ? contentX : width - padding - priceWidth,
      priceY, priceHeight, priceStacked,
      textWidth: bodyWidth,
      textWidthWithPrice: Math.max(1, priceStacked ? bodyWidth : bodyWidth - priceWidth - avatarGap)
    };
  }
  const detailLines = null;
  const bodyHeight = detailLines ? fontSize + detailLines.length * metaFontSize * 1.13 + padding * 2 : 0;
  return {
    detailLines,
    width,
    height: Math.max(avatarSize + padding * 2, bodyHeight),
    radius: getCardRadius(style, fontSize, width, avatarSize + padding * 2),
    padding,
    avatarSize,
    avatarGap,
    contentX,
    fontSize,
    metaFontSize,
    textWidth: Math.max(fontSize * 3, width - contentX - padding),
    textWidthWithPrice: Math.max(fontSize * 3, width - contentX - padding - priceReserve)
  };
}

function getMinimalSideInteractionMetrics(style, event = {}) {
  const fontSize = Math.max(13, Math.floor((Number(style.boxFontSize) || DEFAULT_DANMAKU_STYLE.boxFontSize) * (event.type === 'superchat' ? 0.86 : 0.62)));
  const width = getSideInteractionCardWidth(style, event);
  const dotSize = Math.max(8, Math.round(fontSize * 0.62));
  const gap = Math.max(5, Math.round(fontSize * 0.35));
  const paddingY = Math.max(4, Math.round(fontSize * 0.32));
  const priceReserve = Math.max(60, fontSize * 4);
  const bodyX = dotSize + gap * 2;
  const bodyWidth = Math.max(1, width - bodyX - gap);
  if (event.type === 'superchat') {
    const price = sideInteractionPrice(event);
    const priceWidth = price ? Math.max(54, estimateTextWidth(price, fontSize) + fontSize) : 0;
    const priceStacked = Boolean(price) && bodyWidth - priceWidth - gap < fontSize * 3;
    const priceY = priceStacked ? paddingY + fontSize * 1.25 + gap : paddingY;
    const detailY = Math.max(paddingY + fontSize * 1.25, priceY + fontSize) + gap;
    const detailLines = wrapTextToWidthLines(event.text, bodyWidth, fontSize / 1.22, 64, event.emojiTokens, 1.22);
    const usernameWidth = Math.max(1, priceStacked ? bodyWidth : bodyWidth - priceWidth - gap);
    return {
      detailLines, bodyX, width, height: detailY + Math.max(1, detailLines.length) * fontSize * 1.13 + paddingY,
      radius: 3, dotSize, dotY: paddingY + (fontSize - dotSize) / 2, gap, paddingY, fontSize, detailY, usernameWidth,
      priceWidth, priceX: priceStacked ? bodyX : width - gap - priceWidth, priceY,
      textWidth: bodyWidth, textWidthWithPrice: usernameWidth
    };
  }
  const multiline = event.type === 'superchat' && (String(event.text || '').includes('\n') || estimateTextWidth(event.text, fontSize / 1.22, event.emojiTokens, 1.22) > Math.max(1, bodyWidth - priceReserve - estimateTextWidth(event.user || '观众', fontSize)));
  const detailLines = multiline ? wrapTextToWidthLines(event.text, bodyWidth, fontSize / 1.22, 64, event.emojiTokens, 1.22) : null;
  return {
    detailLines,
    bodyX,
    width,
    height: Math.max(dotSize, fontSize) + paddingY * 2 + (detailLines ? detailLines.length * fontSize * 1.13 : 0),
    radius: 3,
    dotSize,
    gap,
    paddingY,
    fontSize,
    textWidth: Math.max(fontSize * 4, width - dotSize - gap),
    textWidthWithPrice: Math.max(fontSize * 4, width - dotSize - gap - priceReserve)
  };
}

function getSideInteractionCardWidth(style, event = {}) {
  const isGift = event?.type === 'gift';
  const configuredWidth = Number(isGift ? style.giftWidth : style.superChatWidth);
  const fallbackWidth = isGift ? DEFAULT_DANMAKU_STYLE.giftWidth : DEFAULT_DANMAKU_STYLE.superChatWidth;
  return Math.max(220, configuredWidth || fallbackWidth);
}

function sideChatPalette(style) {
  const visualPreset = visualPresetFromStyle(style);
  if (visualPreset === 'h5-card') {
    return {
      avatarText: assColorFromRgb(0xffffff),
      metaBackground: assColorFromRgbWithAlpha(0xd8f5f3, 0x08),
      metaText: assColorFromRgb(0xf8ffff),
      bubbleBackground: assColorFromRgbWithAlpha(0x59cfd7, 0x04),
      bubbleText: assColorFromRgb(0xffffff),
      radius: 16
    };
  }
  if (visualPreset === 'bubble') {
    return {
      avatarText: assColorFromRgb(0xfff5fd),
      metaBackground: assColorFromRgbWithAlpha(0x74486a, 0x1a),
      metaText: assColorFromRgb(0xffe8f8),
      bubbleBackground: assColorFromRgbWithAlpha(0x30222f, 0x12),
      bubbleText: assColorFromRgb(0xfff5fd),
      radius: 28
    };
  }
  return {
    avatarText: assColorFromRgb(0xffffff),
    metaBackground: assColorFromRgbWithAlpha(0x0d1518, 0x32),
    metaText: assColorFromRgb(0xdce8e8),
    bubbleBackground: assColorFromRgbWithAlpha(0x101719, 0x30),
    bubbleText: assColorFromRgb(0xffffff),
    radius: 5
  };
}

function sideInteractionPalette(style, event) {
  const visualPreset = visualPresetFromStyle(style);
  if (visualPreset === 'h5-card') {
    return {
      background: assColorFromRgbWithAlpha(event.type === 'superchat' ? 0xd88a3d : 0xe3a346, 0x03),
      accent: assColorFromRgb(0xffe4b7),
      username: assColorFromRgb(0xffffff),
      detail: assColorFromRgb(0xffffff),
      avatarText: assColorFromRgb(0xffffff),
      priceBackground: assColorFromRgbWithAlpha(0xffffff, 0x00),
      priceText: assColorFromRgb(0xb26a27)
    };
  }
  if (visualPreset === 'bubble') {
    return {
      background: assColorFromRgbWithAlpha(event.type === 'superchat' ? 0x71435f : 0x4d3948, 0x12),
      accent: assColorFromRgb(0xe4acd7),
      username: assColorFromRgb(0xfff5fd),
      detail: assColorFromRgb(0xf2dce9),
      avatarText: assColorFromRgb(0xfff5fd),
      priceBackground: assColorFromRgbWithAlpha(0xf8d8ed, 0x0a),
      priceText: assColorFromRgb(0x6e345a)
    };
  }
  return {
    background: assColorFromRgbWithAlpha(0x0d1416, 0x25),
    accent: assColorFromRgb(0xc6d1d0),
    username: assColorFromRgb(0xffffff),
    detail: assColorFromRgb(0xd7e0df),
    avatarText: assColorFromRgb(0xffffff),
    priceBackground: assColorFromRgbWithAlpha(0xe9efed, 0x10),
    priceText: assColorFromRgb(0x263032)
  };
}

function sideAvatarColor(event) {
  const palette = [0x65cbd4, 0x7c9ce8, 0xe49a6c, 0xa986dc, 0x72b99a, 0xd681aa];
  const key = `${event.uid || ''}:${event.user || '观众'}`;
  let hash = 0;
  for (const character of Array.from(key)) {
    hash = (hash * 31 + (character.codePointAt(0) || 0)) >>> 0;
  }
  return assColorFromRgbWithAlpha(palette[hash % palette.length], 0x03);
}

function getSideAvatarPlacement(event, style, segment) {
  if (visualPresetFromStyle(style) === 'minimal' || !segment) {
    return null;
  }
  const metrics = event.type === 'danmaku' ? getSideChatMetrics(style, event.text, event.emojiTokens) : getSideInteractionCardMetrics(style, event);
  const offsetX = event.type === 'danmaku' ? 0 : metrics.padding;
  const offsetY = event.type === 'danmaku' ? Math.max(0, (metrics.height - metrics.avatarSize) / 2) : metrics.padding;
  const size = Math.max(8, Number(metrics.avatarSize) || 0);
  const ringInset = Math.max(1, size * 0.055);
  const innerSize = Math.max(1, size - ringInset * 2);
  return {
    offsetX,
    offsetY,
    size,
    ringInset,
    innerSize,
    outerX1: segment.x1 + offsetX,
    outerX2: segment.x2 + offsetX,
    outerY1: segment.y1 + offsetY,
    outerY2: segment.y2 + offsetY,
    innerX1: segment.x1 + offsetX + ringInset,
    innerX2: segment.x2 + offsetX + ringInset,
    innerY1: segment.y1 + offsetY + ringInset,
    innerY2: segment.y2 + offsetY + ringInset
  };
}

function renderSideAvatar(event, segment, clip, placement) {
  if (!placement) return [];
  const { offsetX, offsetY, size: safeSize, ringInset, innerSize } = placement;
  const headSize = Math.max(4, safeSize * 0.29);
  const headX = offsetX + (safeSize - headSize) / 2;
  const headY = offsetY + safeSize * 0.21;
  const shouldersWidth = Math.max(6, safeSize * 0.64);
  const shouldersHeight = Math.max(4, safeSize * 0.3);
  const shouldersX = offsetX + (safeSize - shouldersWidth) / 2;
  const shouldersY = offsetY + safeSize * 0.58;
  const softWhite = assColorFromRgbWithAlpha(0xffffff, 0x40);
  return [
    // This remains under the optional raster layer as a safe fallback when a
    // recorded or public Bilibili avatar cannot be fetched during export.
    drawRoundedRect(
      5,
      segment.start,
      segment.end,
      segment.x1 + offsetX,
      segment.y1 + offsetY,
      safeSize,
      safeSize,
      safeSize / 2,
      assColorFromRgbWithAlpha(0xffffff, 0x88),
      segmentShapeOptions(segment, clip, offsetX, offsetY)
    ),
    drawRoundedRect(
      6,
      segment.start,
      segment.end,
      segment.x1 + offsetX + ringInset,
      segment.y1 + offsetY + ringInset,
      innerSize,
      innerSize,
      innerSize / 2,
      sideAvatarColor(event),
      segmentShapeOptions(segment, clip, offsetX + ringInset, offsetY + ringInset)
    ),
    drawRoundedRect(
      7,
      segment.start,
      segment.end,
      segment.x1 + headX,
      segment.y1 + headY,
      headSize,
      headSize,
      headSize / 2,
      softWhite,
      segmentShapeOptions(segment, clip, headX, headY)
    ),
    drawRoundedRect(
      7,
      segment.start,
      segment.end,
      segment.x1 + shouldersX,
      segment.y1 + shouldersY,
      shouldersWidth,
      shouldersHeight,
      shouldersHeight / 2,
      softWhite,
      segmentShapeOptions(segment, clip, shouldersX, shouldersY)
    )
  ];
}

function sideInteractionText(event) {
  const count = Math.max(1, Number(event.count) || 1);
  if (event.type === 'gift') {
    return `投喂 ${event.giftName || '礼物'} x${count}`;
  }
  if (event.type === 'guard') {
    return `开通 ${event.giftName || guardName(event.guardLevel)}${count > 1 ? ` x${count}` : ''}`;
  }
  return event.text ? `醒目留言 ${event.text}` : '发送醒目留言';
}

function sideInteractionPrice(event) {
  const value = event.type === 'superchat' ? Number(event.price) || 0 : resolveGiftTotalPrice(event);
  return value > 0 ? `CNY${formatSuperChatPrice(value)}` : '';
}

function renderSideChatSegment(event, style, segment, clip) {
  if (visualPresetFromStyle(style) === 'minimal') {
    return renderMinimalSideChatSegment(event, style, segment, clip);
  }
  const metrics = getSideChatMetrics(style, event.text, event.emojiTokens);
  const palette = sideChatPalette(style);
  const username = truncateTextToWidth(event.user || '观众', metrics.contentWidth * 0.72, metrics.metaFontSize);
  const nameWidth = Math.min(
    metrics.contentWidth * 0.78,
    Math.max(metrics.metaFontSize * 2.3, estimateTextWidth(username, metrics.metaFontSize) + metrics.metaFontSize)
  );
  const textTag = `${clipTag(clip)}\\an7\\bord0\\shad0`;
  const bubbleX = metrics.contentX;
  const bubbleY = metrics.bubbleTop;
  return [
    ...renderSideAvatar(event, segment, clip, getSideAvatarPlacement(event, style, segment)),
    ...(metrics.metaHeight > 0
      ? [
          drawRoundedRect(
            5,
            segment.start,
            segment.end,
            segment.x1 + bubbleX,
            segment.y1,
            nameWidth,
            metrics.metaHeight,
            metrics.metaHeight / 2,
            palette.metaBackground,
            segmentShapeOptions(segment, clip, bubbleX, 0)
          ),
          dialogue(
            6,
            segment.start,
            segment.end,
            'BoxText',
            `{${textTag}${segmentPositionTag(segment, bubbleX + metrics.metaFontSize / 2, Math.max(0, (metrics.metaHeight - metrics.metaFontSize) / 2))}\\fs${assNumber(
              metrics.metaFontSize
            )}\\1c${palette.metaText}\\b1}${assEscape(username, event.emojiTokens)}`
          )
        ]
      : []),
    drawRoundedRect(
      5,
      segment.start,
      segment.end,
      segment.x1 + bubbleX,
      segment.y1 + bubbleY,
      metrics.bubbleWidth,
      metrics.bubbleHeight,
      palette.radius,
      palette.bubbleBackground,
      segmentShapeOptions(segment, clip, bubbleX, bubbleY)
    ),
    dialogue(
      6,
      segment.start,
      segment.end,
      'BoxText',
      `{${textTag}${segmentPositionTag(segment, bubbleX + metrics.paddingX, bubbleY + metrics.paddingY)}\\fs${assNumber(
        metrics.fontSize
      )}\\1c${palette.bubbleText}\\b1}${assEscape(metrics.wrappedText, event.emojiTokens, metrics.fontSize)}`
    )
  ];
}

function renderMinimalSideChatSegment(event, style, segment, clip) {
  const metrics = getMinimalSideChatMetrics(style, event.text, event.emojiTokens);
  const username = truncateTextToWidth(event.user || '观众', metrics.textWidth * 0.35, metrics.fontSize);
  const detail = truncateTextToWidth(event.text || '', metrics.textWidth - estimateTextWidth(username, metrics.fontSize), metrics.fontSize, event.emojiTokens, 1.22);
  const textTag = `${clipTag(clip)}\\an7\\bord0\\shad0`;
  const dotY = Math.max(0, (metrics.height - metrics.dotSize) / 2);
  return [
    drawRoundedRect(
      5,
      segment.start,
      segment.end,
      segment.x1,
      segment.y1 + dotY,
      metrics.dotSize,
      metrics.dotSize,
      metrics.dotSize / 2,
      sideAvatarColor(event),
      segmentShapeOptions(segment, clip, 0, dotY)
    ),
    dialogue(
      6,
      segment.start,
      segment.end,
      'BoxText',
      `{${textTag}${segmentPositionTag(segment, metrics.dotSize + metrics.gap, 0)}\\fs${assNumber(metrics.fontSize)}\\1c&H00DCE8E8&\\b1}${assEscape(
        username
      , event.emojiTokens)}{\\b0} · ${assEscape(detail, event.emojiTokens, metrics.fontSize)}`
    )
  ];
}

function renderSideInteractionCardSegment(event, style, segment, clip) {
  if (visualPresetFromStyle(style) === 'minimal') {
    return renderMinimalSideInteractionCardSegment(event, style, segment, clip);
  }
  const metrics = getSideInteractionCardMetrics(style, event);
  const palette = sideInteractionPalette(style, event);
  const price = sideInteractionPrice(event);
  const textWidth = price ? metrics.textWidthWithPrice : metrics.textWidth;
  const username = truncateTextToWidth(event.user || '观众', textWidth, metrics.fontSize);
  const detail = metrics.detailLines ? metrics.detailLines.join('\\N') : truncateTextToWidth(sideInteractionText(event), textWidth, metrics.metaFontSize);
  const textTag = `${clipTag(clip)}\\an7\\bord0\\shad0`;
  const textY = metrics.textY ?? (metrics.padding + Math.max(0, Math.floor((metrics.avatarSize - metrics.fontSize - metrics.metaFontSize) / 2)));
  const priceWidth = metrics.priceWidth ?? (price ? Math.max(72, estimateTextWidth(price, metrics.metaFontSize) + metrics.metaFontSize * 1.2) : 0);
  const priceX = metrics.priceX ?? (metrics.width - metrics.padding - priceWidth);
  const priceY = metrics.priceY ?? metrics.padding;
  return [
    drawRoundedRect(
      6,
      segment.start,
      segment.end,
      segment.x1,
      segment.y1,
      metrics.width,
      metrics.height,
      metrics.radius,
      palette.background,
      segmentShapeOptions(segment, clip)
    ),
    ...renderSideAvatar(event, segment, clip, getSideAvatarPlacement(event, style, segment)),
    dialogue(
      8,
      segment.start,
      segment.end,
      'BoxText',
      `{${metrics.nameHeight ? textTag.replace('\\an7', '\\an4') : textTag}${segmentPositionTag(segment, metrics.contentX, textY + (metrics.nameHeight || 0) / 2)}\\fs${assNumber(metrics.fontSize)}\\1c${palette.username}\\b1}${assEscape(
        username
      , event.emojiTokens)}`
    ),
    dialogue(
      8,
      segment.start,
      segment.end,
      'BoxText',
      `{${textTag}${segmentPositionTag(segment, metrics.detailX ?? metrics.contentX, metrics.detailY ?? (textY + metrics.fontSize))}\\fs${assNumber(
        metrics.detailFontSize ?? metrics.metaFontSize
      )}\\1c${palette.detail}\\b${metrics.detailWeight ? 1 : 0}}${assEscape(detail, event.emojiTokens, metrics.detailFontSize ?? metrics.metaFontSize)}`
    ),
    ...(price
      ? [
          drawRoundedRect(
            8,
            segment.start,
            segment.end,
            segment.x1 + priceX,
            segment.y1 + priceY,
            priceWidth,
            metrics.priceHeight ?? metrics.metaFontSize + metrics.padding,
            (metrics.priceHeight ?? metrics.metaFontSize + metrics.padding) / 2,
            palette.priceBackground,
            segmentShapeOptions(segment, clip, priceX, priceY)
          ),
          dialogue(
            9,
            segment.start,
            segment.end,
            'BoxText',
            `{${metrics.priceHeight ? textTag.replace('\\an7', '\\an5') : textTag}${segmentPositionTag(segment, priceX + (metrics.priceHeight ? priceWidth / 2 : metrics.metaFontSize * 0.6), priceY + (metrics.priceHeight ? metrics.priceHeight / 2 : metrics.padding / 2))}\\fs${assNumber(
              metrics.metaFontSize
            )}\\1c${palette.priceText}\\b1}${assEscape(price, event.emojiTokens)}`
          )
        ]
      : [])
  ];
}

function renderMinimalSideInteractionCardSegment(event, style, segment, clip) {
  const metrics = getMinimalSideInteractionMetrics(style, event);
  const price = sideInteractionPrice(event);
  const textWidth = price ? metrics.textWidthWithPrice : metrics.textWidth;
  const username = truncateTextToWidth(event.user || '观众', metrics.usernameWidth ?? textWidth * 0.35, metrics.fontSize);
  const detail = truncateTextToWidth(sideInteractionText(event), textWidth - estimateTextWidth(username, metrics.fontSize), metrics.fontSize);
  const textTag = `${clipTag(clip)}\\an7\\bord0\\shad0`;
  const dotY = metrics.dotY ?? Math.max(0, (metrics.height - metrics.dotSize) / 2);
  const priceWidth = metrics.priceWidth ?? (price ? Math.max(54, estimateTextWidth(price, metrics.fontSize) + metrics.fontSize) : 0);
  const priceX = metrics.priceX ?? (metrics.width - priceWidth);
  const priceY = metrics.priceY ?? metrics.paddingY;
  return [
    drawRoundedRect(
      6,
      segment.start,
      segment.end,
      segment.x1,
      segment.y1,
      metrics.width,
      metrics.height,
      metrics.radius,
      assColorFromRgbWithAlpha(0x0d1416, 0x25),
      segmentShapeOptions(segment, clip)
    ),
    drawRoundedRect(
      7,
      segment.start,
      segment.end,
      segment.x1 + metrics.gap,
      segment.y1 + dotY,
      metrics.dotSize,
      metrics.dotSize,
      metrics.dotSize / 2,
      sideAvatarColor(event),
      segmentShapeOptions(segment, clip, metrics.gap, dotY)
    ),
    dialogue(
      8,
      segment.start,
      segment.end,
      'BoxText',
      `{${textTag}${segmentPositionTag(segment, metrics.dotSize + metrics.gap * 2, metrics.paddingY)}\\fs${assNumber(
        metrics.fontSize
      )}\\1c&H00FFFFFF&\\b1}${assEscape(username, event.emojiTokens)}{\\b0}${metrics.detailLines ? '' : ' · ' + assEscape(detail, event.emojiTokens, metrics.fontSize)}`
    ),
    ...(metrics.detailLines ? [dialogue(8, segment.start, segment.end, 'BoxText',
      `{${textTag}${segmentPositionTag(segment, metrics.bodyX, metrics.detailY ?? (metrics.paddingY + metrics.fontSize))}\\fs${assNumber(metrics.fontSize)}\\1c&H00FFFFFF&\\b1}${assEscape(metrics.detailLines.join('\\N'), event.emojiTokens, metrics.fontSize)}`)] : []),
    ...(price
      ? [
          drawRoundedRect(
            8,
            segment.start,
            segment.end,
            segment.x1 + priceX,
            segment.y1 + priceY,
            priceWidth,
            metrics.fontSize,
            metrics.fontSize / 2,
            assColorFromRgbWithAlpha(0xe9efed, 0x10),
            segmentShapeOptions(segment, clip, priceX, priceY)
          ),
          dialogue(
            9,
            segment.start,
            segment.end,
            'BoxText',
            `{${event.type === 'superchat' ? textTag.replace('\\an7', '\\an5') : textTag}${segmentPositionTag(segment, priceX + (event.type === 'superchat' ? priceWidth / 2 : metrics.fontSize / 2), priceY + (event.type === 'superchat' ? metrics.fontSize / 2 : 0))}\\fs${assNumber(
              metrics.fontSize * 0.82
            )}\\1c&H00323026&\\b1}${assEscape(price, event.emojiTokens)}`
          )
        ]
      : [])
  ];
}

function renderSuperChatCardSegment(event, style, segment, clip) {
  const metrics = getMessageCardMetrics(style, event.text);
  const palette = superChatPalette(event.price || 0, style);
  const username = truncateTextToWidth(event.user || '用户', metrics.textWidth, metrics.fontSize);
  const price = formatSuperChatPrice(event.price);
  const textTag = `${clipTag(clip)}\\an7\\bord0\\shad0`;
  const shapeX = segment.x1;
  const shapeY = segment.y1;
  return [
    drawRoundedRect(
      6,
      segment.start,
      segment.end,
      shapeX,
      shapeY,
      metrics.width,
      metrics.headerHeight,
      metrics.radius,
      palette.header,
      segmentShapeOptions(segment, clip, 0, 0, { tl: true, tr: true, br: false, bl: false })
    ),
    drawRoundedRect(
      6,
      segment.start,
      segment.end,
      shapeX,
      shapeY + metrics.headerHeight,
      metrics.width,
      metrics.bodyHeight,
      metrics.radius,
      palette.body,
      segmentShapeOptions(segment, clip, 0, metrics.headerHeight, { tl: false, tr: false, br: true, bl: true })
    ),
    dialogue(
      7,
      segment.start,
      segment.end,
      'BoxText',
      `{${textTag}${segmentPositionTag(segment, metrics.insetX, metrics.radius / 3)}\\fs${assNumber(
        metrics.fontSize
      )}\\1c${palette.username}\\b1}${assEscape(username, event.emojiTokens)}`
    ),
    dialogue(
      7,
      segment.start,
      segment.end,
      'BoxText',
      `{${textTag}${segmentPositionTag(segment, metrics.insetX, metrics.fontSize + metrics.radius / 3)}\\fs${assNumber(
        metrics.metaFontSize
      )}\\1c${palette.detail || '&H00313131&'}\\b0}${assEscape(`SuperChat CNY ${price}`, event.emojiTokens)}`
    ),
    dialogue(
      7,
      segment.start,
      segment.end,
      'BoxText',
      `{${textTag}${segmentPositionTag(segment, metrics.insetX, metrics.headerHeight)}\\fs${assNumber(
        metrics.fontSize
      )}\\1c${palette.bodyText || '&H00FFFFFF&'}\\b0}${assEscape(metrics.wrappedText, event.emojiTokens, metrics.fontSize)}`
    )
  ];
}

function renderGuardCardSegment(event, style, segment, clip) {
  const metrics = getGuardCardMetrics(style);
  const palette = guardCardPalette(event.guardLevel, resolveGiftTotalPrice(event), style);
  const username = truncateTextToWidth(event.user || '用户', metrics.textWidth, metrics.fontSize);
  const role = event.giftName || guardName(event.guardLevel);
  const count = Math.max(1, Number(event.count) || 1);
  const welcome = `Welcome new ${role}${count > 1 ? ` x${count}` : ''}!`;
  const textTag = `${clipTag(clip)}\\an7\\bord0\\shad0`;
  return [
    drawRoundedRect(
      6,
      segment.start,
      segment.end,
      segment.x1,
      segment.y1,
      metrics.width,
      metrics.height,
      metrics.radius,
      palette.background,
      segmentShapeOptions(segment, clip)
    ),
    dialogue(
      7,
      segment.start,
      segment.end,
      'BoxText',
      `{${textTag}${segmentPositionTag(segment, metrics.insetX, metrics.radius / 3)}\\fs${assNumber(
        metrics.fontSize
      )}\\1c${palette.username}\\b0}${assEscape(username, event.emojiTokens)}`
    ),
    dialogue(
      7,
      segment.start,
      segment.end,
      'BoxText',
      `{${textTag}${segmentPositionTag(segment, metrics.insetX, metrics.fontSize + metrics.radius / 3)}\\fs${assNumber(
        metrics.metaFontSize
      )}\\1c${palette.detail || '&H00313131&'}\\b0}${assEscape(
        truncateTextToWidth(welcome, metrics.textWidth, metrics.metaFontSize)
      , event.emojiTokens)}`
    )
  ];
}

function renderGiftCardSegment(event, style, segment, clip) {
  const metrics = getGiftCardMetrics(style, event);
  const palette = giftCardPalette(resolveGiftTotalPrice(event), style);
  const username = truncateTextToWidth(event.user || '用户', metrics.textWidth, metrics.fontSize);
  const count = Math.max(1, Number(event.count) || 1);
  const giftText = `赠送 ${event.giftName || '礼物'} x${count}`;
  const textTag = `${clipTag(clip)}\\an7\\bord0\\shad0`;
  return [
    drawRoundedRect(
      6,
      segment.start,
      segment.end,
      segment.x1,
      segment.y1,
      metrics.width,
      metrics.height,
      metrics.radius,
      palette.background,
      segmentShapeOptions(segment, clip)
    ),
    drawRoundedRect(
      7,
      segment.start,
      segment.end,
      segment.x1,
      segment.y1,
      Math.max(5, metrics.radius / 2.4),
      metrics.height,
      Math.max(2, metrics.radius / 3),
      palette.accent,
      segmentShapeOptions(segment, clip, 0, 0, { tl: true, tr: false, br: false, bl: true })
    ),
    dialogue(
      8,
      segment.start,
      segment.end,
      'BoxText',
      `{${textTag}${segmentPositionTag(segment, metrics.insetX, metrics.radius / 3)}\\fs${assNumber(
        metrics.fontSize
      )}\\fsp0.2\\1c${palette.username}\\b1}${assEscape(username, event.emojiTokens)}`
    ),
    dialogue(
      8,
      segment.start,
      segment.end,
      'BoxText',
      `{${textTag}${segmentPositionTag(segment, metrics.insetX, metrics.fontSize + metrics.radius / 3)}\\fs${assNumber(
        metrics.metaFontSize
      )}\\fsp0.15\\1c${palette.detail}\\b0}${assEscape(
        truncateTextToWidth(giftText, metrics.textWidth, metrics.metaFontSize)
      , event.emojiTokens)}`
    )
  ];
}

function getMessageCardMetrics(style, text, maxLines = 64) {
  const fontSize = Math.max(12, Number(style.boxFontSize) || DEFAULT_DANMAKU_STYLE.boxFontSize);
  const width = Math.max(220, Number(style.superChatWidth) || DEFAULT_DANMAKU_STYLE.superChatWidth);
  const radius = getCardRadius(style, fontSize, width, fontSize * 2.5);
  const insetX = radius / 2;
  const metaFontSize = Math.max(12, Math.floor(fontSize * MESSAGE_CARD.metaFontScale));
  const headerHeight = fontSize + metaFontSize + radius / 2;
  const textWidth = width - insetX * 2;
  const wrappedLines = wrapTextToWidthLines(text, textWidth, fontSize / 1.25, maxLines);
  const bodyLines = wrappedLines.length ? wrappedLines : [''];
  const bodyHeight = bodyLines.length * fontSize + radius / 2;
  return {
    width,
    height: headerHeight + bodyHeight,
    radius,
    insetX,
    fontSize,
    metaFontSize,
    headerHeight,
    bodyHeight,
    textWidth,
    wrappedText: bodyLines.join('\\N')
  };
}

function getGuardCardMetrics(style) {
  const fontSize = Math.max(12, Number(style.boxFontSize) || DEFAULT_DANMAKU_STYLE.boxFontSize);
  const width = Math.max(220, Number(style.superChatWidth) || DEFAULT_DANMAKU_STYLE.superChatWidth);
  const metaFontSize = Math.max(12, Math.floor(fontSize * MESSAGE_CARD.metaFontScale));
  const radius = getCardRadius(style, fontSize, width, fontSize + metaFontSize + fontSize / 2);
  const height = fontSize + metaFontSize + radius;
  return {
    width,
    height,
    radius,
    insetX: radius / 2,
    fontSize,
    metaFontSize,
    textWidth: width - radius
  };
}

function getGiftCardMetrics(style, event = {}) {
  const panelWidth = Math.max(160, Number(style.superChatWidth) || DEFAULT_DANMAKU_STYLE.superChatWidth);
  const configuredWidth = Math.max(160, Number(style.giftWidth) || DEFAULT_DANMAKU_STYLE.giftWidth);
  // Gifts should read as a compact ticker, not as a full-width SuperChat card.
  // Keep enough room for ordinary names while reserving the wide card only for
  // unusually long names or gift titles.
  const maxWidth = Math.max(160, Math.min(configuredWidth, panelWidth * 0.88));
  const fontSize = Math.max(
    12,
    Math.min(
      Number(style.boxFontSize) || DEFAULT_DANMAKU_STYLE.boxFontSize,
      Number(style.giftFontSize) || DEFAULT_DANMAKU_STYLE.giftFontSize
    )
  );
  const metaFontSize = Math.max(12, Math.floor(fontSize * MESSAGE_CARD.metaFontScale));
  const nominalHeight = fontSize + metaFontSize + fontSize / 2;
  const radius = getCardRadius(style, fontSize, maxWidth, nominalHeight);
  const insetX = Math.max(radius / 2, Math.round(fontSize * 0.58));
  const username = String(event.user || '用户');
  const count = Math.max(1, Number(event.count) || 1);
  const giftText = `赠送 ${event.giftName || '礼物'} x${count}`;
  const maximumTextWidth = Math.max(1, maxWidth - insetX * 2);
  const minimumTextWidth = Math.min(maximumTextWidth, Math.max(156, fontSize * 8.8));
  const desiredTextWidth = Math.max(
    estimateTextWidth(username, fontSize),
    estimateTextWidth(giftText, metaFontSize)
  );
  const textWidth = clamp(Math.ceil(desiredTextWidth + fontSize * 0.55), minimumTextWidth, maximumTextWidth);
  const width = Math.max(1, textWidth + insetX * 2);
  const height = Math.max(fontSize + metaFontSize + radius, Number(style.giftHeight) || 0);
  return {
    width,
    height,
    radius,
    insetX,
    fontSize,
    metaFontSize,
    textWidth
  };
}

function getCardRadius(style, fontSize, width, height) {
  if (normalizeDanmakuStylePreset(style?.visualPreset) === DEFAULT_DANMAKU_STYLE_PRESET) {
    return fontSize / 2;
  }
  const configured = Number(style?.giftRadius);
  return clamp(Number.isFinite(configured) && configured > 0 ? configured : fontSize / 2, 0, Math.min(width, height) / 2);
}

function drawRect(layer, start, end, x, y, width, height, color) {
  const shape = `m 0 0 l ${width} 0 l ${width} ${height} l 0 ${height}`;
  return dialogue(
    layer,
    start,
    end,
    'Shape',
    `{\\fad(120,260)\\p1\\pos(${x},${y})\\bord0\\shad0${assShapeColorTags(color)}}${shape}`
  );
}

function drawRoundedRect(layer, start, end, x, y, width, height, radius, color, options = {}) {
  const shape = roundedRectPath(width, height, radius, options.corners);
  const position = options.move
    ? `\\move(${assNumber(options.move.x1)},${assNumber(options.move.y1)},${assNumber(options.move.x2)},${assNumber(
        options.move.y2
      )})`
    : `\\pos(${assNumber(x)},${assNumber(y)})`;
  const fade = options.fade === false ? '' : '\\fad(120,260)';
  return dialogue(
    layer,
    start,
    end,
    'Shape',
    `{${fade}${clipTag(options.clip)}\\p1${position}\\bord0\\shad0${assShapeColorTags(color)}}${shape}`
  );
}

function roundedRectPath(width, height, radius, corners = {}) {
  const w = Math.max(0, Number(width) || 0);
  const h = Math.max(0, Number(height) || 0);
  const r = clamp(Number(radius) || 0, 0, Math.min(w, h) / 2);
  if (r <= 0) {
    return `m 0 0 l ${assNumber(w)} 0 l ${assNumber(w)} ${assNumber(h)} l 0 ${assNumber(h)}`;
  }
  const c = r * 0.55228475;
  const corner = {
    tl: corners.tl !== false,
    tr: corners.tr !== false,
    br: corners.br !== false,
    bl: corners.bl !== false
  };
  return [
    `m ${assNumber(corner.tl ? r : 0)} 0`,
    `l ${assNumber(corner.tr ? w - r : w)} 0`,
    corner.tr
      ? `b ${assNumber(w - r + c)} 0 ${assNumber(w)} ${assNumber(r - c)} ${assNumber(w)} ${assNumber(r)}`
      : '',
    `l ${assNumber(w)} ${assNumber(corner.br ? h - r : h)}`,
    corner.br
      ? `b ${assNumber(w)} ${assNumber(h - r + c)} ${assNumber(w - r + c)} ${assNumber(h)} ${assNumber(
          w - r
        )} ${assNumber(h)}`
      : '',
    `l ${assNumber(corner.bl ? r : 0)} ${assNumber(h)}`,
    corner.bl
      ? `b ${assNumber(r - c)} ${assNumber(h)} 0 ${assNumber(h - r + c)} 0 ${assNumber(h - r)}`
      : '',
    `l 0 ${assNumber(corner.tl ? r : 0)}`,
    corner.tl
      ? `b 0 ${assNumber(r - c)} ${assNumber(r - c)} 0 ${assNumber(r)} 0`
      : ''
  ].join(' ');
}

function getDanmakuLayoutMetrics(style, areaValue) {
  const area = DANMAKU_DISPLAY_AREAS[normalizeDanmakuDisplayArea(areaValue)];
  const hasTop = style.danmakuAreaTop !== null && style.danmakuAreaTop !== undefined && String(style.danmakuAreaTop).trim() !== '';
  const hasBottom = style.danmakuAreaBottom !== null && style.danmakuAreaBottom !== undefined && String(style.danmakuAreaBottom).trim() !== '';
  const configuredTop = Number(style.danmakuAreaTop);
  const configuredBottom = Number(style.danmakuAreaBottom);
  const top = hasTop && Number.isFinite(configuredTop) ? configuredTop : Number(style.danmakuTop) || 0;
  const lineHeight = Math.max(1, Number(style.danmakuLineHeight) || DEFAULT_DANMAKU_STYLE.danmakuLineHeight);
  const playHeight = Math.max(lineHeight, Number(style.playHeight) || DEFAULT_DANMAKU_STYLE.playHeight);
  const bottom = hasBottom && Number.isFinite(configuredBottom)
    ? clamp(configuredBottom, top + lineHeight, playHeight)
    : clamp(playHeight * area.ratio, top + lineHeight, playHeight);
  const lanes = Math.max(1, Math.floor((bottom - top) / lineHeight));
  return {
    top,
    bottom,
    lanes,
    avoidOverlap: area.avoidOverlap
  };
}

function clipTag(clip) {
  if (!clip) {
    return '';
  }
  return `\\clip(${assNumber(clip.x1)},${assNumber(clip.y1)},${assNumber(clip.x2)},${assNumber(clip.y2)})`;
}

function assNumber(value) {
  const rounded = Math.round((Number(value) || 0) * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded).replace(/0+$/, '').replace(/\.$/, '');
}

function assShapeColorTags(color) {
  const match = /^&H([0-9a-f]{6}|[0-9a-f]{8})&$/i.exec(String(color || ''));
  if (!match) {
    return `\\1c${color}`;
  }
  const raw = match[1].toUpperCase();
  if (raw.length === 6) {
    return `\\1c&H${raw}&`;
  }
  return `\\1c&H${raw.slice(2)}&\\1a&H${raw.slice(0, 2)}&`;
}

function dialogue(layer, start, end, style, text) {
  const emit = value => `Dialogue: ${layer},${assTime(start)},${assTime(end)},${style},,0,0,0,,${value}`;
  if (!text.includes('{br2k-emoji:')) return emit(text);
  // Use the same explicit run positions as Scene. A font's blank advance
  // (including scaled blanks) cannot be used as an image-width contract.
  const head = text.match(/^\{[^}]*\}/)?.[0] || '';
  const size = Number(head.match(/\\fs([\d.]+)/)?.[1]) || Number(text.match(/br2k-emoji:[\d.]+,([\d.]+)/)?.[1]) || 20;
  const advance = style === 'Danmaku' ? size : size / 1.22;
  const lineHeight = size * (style === 'Danmaku' ? 1.2 : 1.13);
  let x = 0, y = 0, runX = 0, run = '', overrides = '';
  const lines = [];
  const position = tags => tags.replace(/\\pos\(([-\d.]+),([-\d.]+)\)/g,
    (_, px, py) => `\\pos(${assNumber(Number(px) + runX)},${assNumber(Number(py) + y)})`)
    .replace(/\\move\(([-\d.]+),([-\d.]+),([-\d.]+),([-\d.]+)([^)]*)\)/g,
      (_, x1, y1, x2, y2, rest) => `\\move(${assNumber(Number(x1) + runX)},${assNumber(Number(y1) + y)},${assNumber(Number(x2) + runX)},${assNumber(Number(y2) + y)}${rest})`);
  const flush = () => {
    if (run) lines.push(emit(position(head) + run));
    run = '';
  };
  for (const part of text.slice(head.length).split(/(\{[^}]*\}|\\N)/)) {
    const emoji = part.match(/^\{br2k-emoji:([\d.]+),[\d.]+\}$/);
    if (emoji) { flush(); x += Number(emoji[1]); continue; }
    if (part === '\\N') { flush(); x = 0; y += lineHeight; continue; }
    if (part.startsWith('{')) { overrides += part; if (run) run += part; continue; }
    if (!part) continue;
    if (!run) { runX = x; run = overrides; }
    run += part;
    x += graphemes(part).reduce((total, glyph) => total + glyphWidthFactor(glyph) * advance, 0);
  }
  flush();
  return lines.join('\n');
}

function assTime(seconds) {
  const safe = Math.max(0, seconds);
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = Math.floor(safe % 60);
  const cs = Math.floor((safe - Math.floor(safe)) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function assEscape(text, tokens, fontSize = 20) {
  return graphemes(String(text || '').replace(/[{}]/g, '')).map(glyph => tokens?.[glyph]
    ? `{br2k-emoji:${assNumber(emojiWidthFactor(tokens[glyph]) * fontSize)},${assNumber(fontSize)}}` : glyph).join('')
    .replace(/\r?\n/g, '\\N');
}

function assColorFromRgb(rgb) {
  const value = Number(rgb) || 0xffffff;
  const r = (value >> 16) & 0xff;
  const g = (value >> 8) & 0xff;
  const b = value & 0xff;
  return `&H00${hex2(b)}${hex2(g)}${hex2(r)}&`;
}

function assColorFromRgbWithAlpha(rgb, alpha) {
  return assColorFromRgb(rgb).replace('&H00', `&H${hex2(clamp(alpha, 0, 255))}`);
}

function hex2(value) {
  return Number(value).toString(16).padStart(2, '0').toUpperCase();
}

function visualPresetFromStyle(style) {
  return normalizeDanmakuStylePreset(typeof style === 'string' ? style : style?.visualPreset);
}

function superChatPalette(price, style) {
  const visualPreset = visualPresetFromStyle(style);
  if (visualPreset === 'h5-card') {
    return {
      header: assColorFromRgb(0xffe9c8),
      body: assColorFromRgb(0xb85a25),
      username: assColorFromRgb(0x462a14),
      detail: assColorFromRgb(0x583b25),
      bodyText: assColorFromRgb(0xffffff)
    };
  }
  if (visualPreset === 'bubble') {
    return {
      header: assColorFromRgbWithAlpha(0x484444, 0x24),
      body: assColorFromRgbWithAlpha(0x251f24, 0x1a),
      username: assColorFromRgb(0xfdf4ff),
      detail: assColorFromRgb(0xe5cfde),
      bodyText: assColorFromRgb(0xffffff)
    };
  }
  if (visualPreset === 'minimal') {
    return {
      header: assColorFromRgbWithAlpha(0x1e1b18, 0x2a),
      body: assColorFromRgbWithAlpha(0x151412, 0x32),
      username: assColorFromRgb(0xffffff),
      detail: assColorFromRgb(0xd8d2ce),
      bodyText: assColorFromRgb(0xffffff)
    };
  }
  if (price >= 2000) {
    return { header: '&H00D8D8FF&', body: '&H00321AAB&', username: '&H001B0E5E&' };
  }
  if (price >= 1000) {
    return { header: '&H00E4E7FF&', body: '&H004D4DE5&', username: '&H00333398&' };
  }
  if (price >= 500) {
    return { header: '&H00D2EAFF&', body: '&H004394E0&', username: '&H002C6193&' };
  }
  if (price >= 100) {
    return { header: '&H00C5F1FF&', body: '&H002BB5E2&', username: '&H001C7795&' };
  }
  if (price >= 50) {
    return { header: '&H00FDFFDB&', body: '&H009E7D42&', username: '&H00514022&' };
  }
  return { header: '&H00FFF5ED&', body: '&H00B2602A&', username: '&H00653617&' };
}

function guardCardPalette(level, price, style) {
  const visualPreset = visualPresetFromStyle(style);
  if (visualPreset === 'h5-card') {
    return {
      background: assColorFromRgb(0xfbe6d0),
      username: assColorFromRgb(0x723b21),
      detail: assColorFromRgb(0x62422b)
    };
  }
  if (visualPreset === 'bubble') {
    return {
      background: assColorFromRgbWithAlpha(0x433b44, 0x20),
      username: assColorFromRgb(0xfff6fd),
      detail: assColorFromRgb(0xe8d8e3)
    };
  }
  if (visualPreset === 'minimal') {
    return {
      background: assColorFromRgbWithAlpha(0x1d1b19, 0x38),
      username: assColorFromRgb(0xffffff),
      detail: assColorFromRgb(0xd8d2ce)
    };
  }
  const rank = Number(level) || 0;
  if (rank === 1) {
    return { background: '&H00E5E5FF&', username: '&H000F0F75&' };
  }
  if (rank === 2) {
    return { background: '&H00CAF9F8&', username: '&H001A8B87&' };
  }
  if (rank >= 3) {
    return { background: '&H00FCE8D8&', username: '&H008A3619&' };
  }
  if (Number(price) >= 19998) {
    return { background: '&H00E5E5FF&', username: '&H000F0F75&' };
  }
  if (Number(price) >= 1998) {
    return { background: '&H00CAF9F8&', username: '&H001A8B87&' };
  }
  return { background: '&H00FCE8D8&', username: '&H008A3619&' };
}

function giftCardPalette(price = 0, style) {
  const visualPreset = visualPresetFromStyle(style);
  if (visualPreset === 'h5-card') {
    return {
      background: assColorFromRgbWithAlpha(0xfff2e5, 0x08),
      accent: assColorFromRgb(0xe0873a),
      username: assColorFromRgb(0x613a22),
      detail: assColorFromRgb(0x6a4a35)
    };
  }
  if (visualPreset === 'bubble') {
    return {
      background: assColorFromRgbWithAlpha(0x50444e, 0x24),
      accent: assColorFromRgb(0xe0a6d3),
      username: assColorFromRgb(0xfff7fd),
      detail: assColorFromRgb(0xe4d2e0)
    };
  }
  if (visualPreset === 'minimal') {
    return {
      background: assColorFromRgbWithAlpha(0x1d1b19, 0x36),
      accent: assColorFromRgb(0xd6cec7),
      username: assColorFromRgb(0xffffff),
      detail: assColorFromRgb(0xd8d2ce)
    };
  }
  const amount = Number(price) || 0;
  if (amount >= 1000) {
    return {
      background: '&H12FFF3DF&',
      accent: '&H003CA3FF&',
      username: '&H00562E08&',
      detail: '&H00544336&'
    };
  }
  if (amount >= 100) {
    return {
      background: '&H12F8F1FF&',
      accent: '&H00D45BFF&',
      username: '&H006A238F&',
      detail: '&H00544350&'
    };
  }
  return {
    background: '&H18F7F3FF&',
    accent: '&H00C46CFF&',
    username: '&H00502980&',
    detail: '&H0054434B&'
  };
}

function formatSuperChatPrice(value) {
  const amount = Math.max(0, Number(value) || 0);
  return Number.isInteger(amount) ? String(amount) : amount.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

function chooseLane(lanes, start, duration) {
  let best = 0;
  for (let index = 0; index < lanes.length; index += 1) {
    if (lanes[index] <= start) {
      best = index;
      break;
    }
    if (lanes[index] < lanes[best]) {
      best = index;
    }
  }
  lanes[best] = start + duration;
  return best;
}

function chooseLaneWithoutOverlap(lanes, start, duration) {
  let best = 0;
  for (let index = 0; index < lanes.length; index += 1) {
    if (lanes[index] <= start) {
      best = index;
      break;
    }
    if (lanes[index] < lanes[best]) {
      best = index;
    }
  }
  const displayStart = Math.max(start, lanes[best]);
  lanes[best] = displayStart + duration;
  return { row: best, start: displayStart };
}

function estimateTextWidth(text, fontSize, tokens, emojiScale = 1) {
  const length = graphemes(text).reduce((sum, char) => {
    return sum + (tokens?.[char] ? emojiWidthFactor(tokens[char]) * emojiScale : glyphWidthFactor(char));
  }, 0);
  return Math.ceil(length * fontSize);
}

function glyphWidthFactor(char) {
  if (char === '\u3000') return 1;
  if (char.length > 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(char)) return 1;
  const codePoint = String(char || '').codePointAt(0) || 0;
  if (
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    codePoint === 0x200d
  ) {
    return 0;
  }
  if (/\s/u.test(char)) {
    return 0.35;
  }
  if (
    codePoint >= 0x2e80 ||
    (codePoint >= 0x1100 && codePoint <= 0x11ff) ||
    (codePoint >= 0x2600 && codePoint <= 0x27ff)
  ) {
    return 1;
  }
  if (/[A-Z]/.test(char)) {
    return 0.66;
  }
  if (/[ilI1.,'`:;|!]/.test(char)) {
    return 0.32;
  }
  return 0.58;
}

function truncateText(text, max) {
  const chars = graphemes(text);
  if (chars.length <= max) {
    return text || '';
  }
  return `${chars.slice(0, max - 1).join('')}…`;
}

function truncateTextToWidth(text, maxWidth, fontSize, tokens, emojiScale = 1) {
  const original = String(text || '');
  const safeWidth = Math.max(20, Number(maxWidth) || 20);
  if (estimateTextWidth(original, fontSize, tokens, emojiScale) <= safeWidth) {
    return original;
  }
  const chars = graphemes(original.replace(/…+$/u, ''));
  let output = '';
  for (const char of chars) {
    const next = `${output}${char}`;
    if (estimateTextWidth(`${next}…`, fontSize, tokens, emojiScale) > safeWidth) {
      return output ? `${output}…` : '…';
    }
    output = next;
  }
  return `${output}…`;
}

function wrapText(text, maxCharsPerLine, maxLines) {
  const chars = graphemes(text);
  const lines = [];
  for (let index = 0; index < chars.length && lines.length < maxLines; index += maxCharsPerLine) {
    lines.push(chars.slice(index, index + maxCharsPerLine).join(''));
  }
  if (chars.length > maxCharsPerLine * maxLines && lines.length > 0) {
    lines[lines.length - 1] = `${Array.from(lines[lines.length - 1])
      .slice(0, maxCharsPerLine - 1)
      .join('')}…`;
  }
  return lines.join('\\N');
}

function wrapTextToWidth(text, maxWidth, fontSize, maxLines) {
  return wrapTextToWidthLines(text, maxWidth, fontSize, maxLines).join('\\N');
}

function wrapTextToWidthLines(text, maxWidth, fontSize, maxLines, tokens, emojiScale = 1) {
  const chars = graphemes(text);
  const safeWidth = Math.max(20, Number(maxWidth) || 20);
  const safeMaxLines = Math.max(1, Math.floor(Number(maxLines) || 1));
  const lines = [];
  let current = '';
  let truncated = false;
  let index = 0;
  for (; index < chars.length; index += 1) {
    const char = chars[index];
    if (char === '\n' || char === '\r' || char === '\r\n') {
      if (char === '\r' && chars[index + 1] === '\n') {
        index += 1;
      }
      lines.push(current);
      current = '';
      if (lines.length >= safeMaxLines) {
        truncated = index < chars.length - 1;
        break;
      }
      continue;
    }
    const next = `${current}${char}`;
    if (current && estimateTextWidth(next, fontSize, tokens, emojiScale) > safeWidth) {
      lines.push(current);
      current = char;
      if (lines.length >= safeMaxLines) {
        truncated = true;
        break;
      }
      continue;
    }
    current = next;
  }
  if (!truncated && lines.length < safeMaxLines && current) {
    lines.push(current);
  }
  if (index < chars.length - 1) {
    truncated = true;
  }
  if (truncated && lines.length > 0) {
    lines[lines.length - 1] = truncateTextToWidth(`${lines[lines.length - 1]}…`, safeWidth, fontSize, tokens, emojiScale);
  }
  return lines;
}

module.exports = {
  DEFAULT_CJK_FONT,
  danmakuCommandType,
  getDanmakuEventVideoTime,
  normalizeDanmakuEvent,
  classifyDanmakuEventIgnore,
  DANMAKU_DISPLAY_AREAS,
  normalizeDanmakuDisplayArea,
  danmakuDisplayAreaLabel,
  inspectDanmakuFile,
  readDanmakuEvents,
  ensureDanmakuCss,
  readDanmakuStyle,
  createDefaultDanmakuCss,
  parseCssVariables,
  normalizeDanmakuStyle,
  adaptDanmakuStyleToVideo,
  normalizeDanmakuStylePreset,
  getDanmakuStylePreset,
  normalizeDanmakuStyleLayout,
  resolveDanmakuStyle,
  DANMAKU_STYLE_PRESETS,
  prepareAssEvents,
  getDanmakuEventDuration,
  getRollingDanmakuDuration,
  chooseRollingDanmakuLane,
  createMessageTimeline,
  getMessageItemMetrics,
  getSideChatMetrics,
  getMinimalSideChatMetrics,
  getSideInteractionCardMetrics,
  getMinimalSideInteractionMetrics,
  getSideAvatarPlacement,
  sideChatPalette,
  sideInteractionPalette,
  sideAvatarColor,
  sideInteractionText,
  sideInteractionPrice,
  superChatPalette,
  guardCardPalette,
  giftCardPalette,
  formatSuperChatPrice,
  visualPresetFromStyle,
  createAvatarOverlayPlan,
  createAss,
  drawRect,
  drawRoundedRect,
  roundedRectPath,
  getDanmakuLayoutMetrics,
  dialogue,
  assTime,
  assEscape,
  assColorFromRgb,
  assShapeColorTags,
  hex2,
  chooseLane,
  chooseLaneWithoutOverlap,
  estimateTextWidth,
  glyphWidthFactor,
  truncateText,
  truncateTextToWidth,
  wrapText,
  wrapTextToWidth,
  wrapTextToWidthLines
};
