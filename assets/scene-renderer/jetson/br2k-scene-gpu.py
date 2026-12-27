#!/usr/bin/python3
"""BiliRecord2K GPU Scene Graph renderer for Jetson.

The helper supports both the compatible I420/GStreamer Scene path and the
production qtdemux -> nvv4l2decoder -> NVMM -> nvivafilter CUDA Scene ->
nvv4l2 encoder path.  It intentionally accepts a JSON request file rather
than command fragments.  The Node service stays responsible for Scene
requests, avatar/texture resources, and final audio muxing.
"""

import argparse
import ctypes
import gc
import hashlib
import io
import json
import math
import os
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from collections import deque
from fractions import Fraction

# Private GPU plugins are packaged outside the system GStreamer directory so
# an application update never mutates JetPack's files.
PRIVATE_GST_PLUGIN_DIR = '/usr/lib/bili-record-2k/gst-plugins'
if os.path.isdir(PRIVATE_GST_PLUGIN_DIR):
    existing_plugin_path = os.environ.get('GST_PLUGIN_PATH_1_0', '')
    if PRIVATE_GST_PLUGIN_DIR not in existing_plugin_path.split(os.pathsep):
        os.environ['GST_PLUGIN_PATH_1_0'] = PRIVATE_GST_PLUGIN_DIR + (os.pathsep + existing_plugin_path if existing_plugin_path else '')

try:
    import gi
    gi.require_version('Gst', '1.0')
    gi.require_version('GstController', '1.0')
    from gi.repository import GLib, Gst, GstController
    from PIL import Image, ImageDraw, ImageFilter, ImageFont
except Exception as error:  # pragma: no cover - executed on the Jetson only
    print('GPU Scene runtime import failed: ' + str(error), file=sys.stderr)
    sys.exit(2)

PROTOCOL = 'bili-record2k.gpu-scene-render/v1'
CAPABILITIES = ['Text', 'Image', 'Avatar', 'Rect', 'Card', 'SuperChat', 'Gift', 'Move', 'Fade', 'Scale']
REQUIRED_ELEMENTS = ['appsrc', 'glupload', 'glvideomixer', 'gldownload', 'videoconvert', 'nvvidconv', 'nvv4l2h264enc', 'nvv4l2h265enc']
# nvivafilter is Jetson's supported CUDA callback bridge for NVMM allocated by
# nvvidconv.  Do not insert the direct V4l2Memory-only test element here.
CUDA_NVMM_REQUIRED_ELEMENTS = [
    'capssetter',
    'appsrc', 'videotestsrc', 'concat', 'queue', 'nvvidconv', 'nvivafilter', 'nvv4l2h264enc', 'nvv4l2h265enc'
]
# A test-only override lets the Orin visual gate exercise a freshly compiled
# CUDA customer library before it replaces the packaged production binary.
CUDA_SCENE_CUSTOMER_LIBRARY = str(os.environ.get('BR2K_CUDA_SCENE_CUSTOMER_LIBRARY') or '').strip() or os.path.join(
    PRIVATE_GST_PLUGIN_DIR, 'libbr2k-scene-cuda-process.so'
)


def fail(message):
    raise RuntimeError(message)


def native_nvmm_trace(message):
    """Opt-in diagnostics for the native NVMM admission probe."""
    if os.environ.get('BR2K_NATIVE_NVMM_TRACE') == '1':
        print('[native-nvmm] ' + str(message), file=sys.stderr, flush=True)


def number(value, default=0.0):
    try:
        result = float(value)
        return result if math.isfinite(result) else default
    except (TypeError, ValueError):
        return default


def fps_caps(value):
    fraction = Fraction(max(1.0, number(value, 30))).limit_denominator(1001)
    return '%d/%d' % (fraction.numerator, fraction.denominator)


def rgba(value, opacity=1.0):
    text = str(value or '#ffffff').lstrip('#')
    if len(text) != 6 or any(char not in '0123456789abcdefABCDEF' for char in text):
        text = 'ffffff'
    alpha = max(0, min(255, round(number(opacity, 1) * 255)))
    return tuple(int(text[offset:offset + 2], 16) for offset in (0, 2, 4)) + (alpha,)


def ass_rgba(value):
    match = __import__('re').match(r'^&H([0-9a-fA-F]{8})&$', str(value or ''))
    if not match:
        return rgba(value, 1)
    raw = match.group(1)
    return (int(raw[6:8], 16), int(raw[4:6], 16), int(raw[2:4], 16), 255 - int(raw[0:2], 16))


FONT_CACHE = {}


def font_for(props, size):
    key = (str(props.get('fontFamily') or 'Noto Sans CJK SC'), max(1, round(size)), number(props.get('fontWeight'), 400))
    if key in FONT_CACHE:
        return FONT_CACHE[key]
    family = str(props.get('fontFamily') or 'sans-serif').replace('\n', ' ').replace('\r', ' ').strip() or 'sans-serif'
    # Fontconfig resolves both the CJK face within a TTC and its weight.  PIL
    # otherwise silently loads face 0 (Japanese for NotoSansCJK) and regular
    # weight for every node, which visibly diverges from libass on Chinese
    # glyphs, usernames and price pills.
    weight = number(props.get('fontWeight'), 400)
    pattern = family + (':style=Bold' if weight >= 600 else ':style=Regular')
    path, face_index = '', 0
    try:
        result = subprocess.run(['fc-match', '-f', '%{file}\t%{index}', pattern], capture_output=True, text=True, timeout=3, check=False)
        fields = result.stdout.strip().split('\t', 1)
        path = fields[0]
        face_index = int(fields[1]) if len(fields) > 1 and fields[1].isdigit() else 0
    except Exception:
        pass
    fallback = '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc' if weight >= 600 else '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'
    for candidate, index in [(path, face_index), (fallback, 2), ('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 0)]:
        try:
            if candidate and os.path.isfile(candidate):
                font = ImageFont.truetype(candidate, max(1, round(size)), index=index)
                if len(FONT_CACHE) >= 16:
                    FONT_CACHE.pop(next(iter(FONT_CACHE)))
                FONT_CACHE[key] = font
                return font
        except Exception:
            pass
    return ImageFont.load_default()


class AssImage(ctypes.Structure):
    pass


AssImage._fields_ = [
    ('w', ctypes.c_int), ('h', ctypes.c_int), ('stride', ctypes.c_int), ('bitmap', ctypes.POINTER(ctypes.c_ubyte)),
    ('color', ctypes.c_uint32), ('dst_x', ctypes.c_int), ('dst_y', ctypes.c_int), ('next', ctypes.POINTER(AssImage)),
    ('type', ctypes.c_int)
]


class LibassTextRenderer:
    """Render text through the same libass rasterizer as the frozen oracle.

    CUDA only receives the resulting immutable RGBA glyph texture and still
    performs every per-frame blend/animation.  This avoids Pillow selecting a
    different TTC face or using different CJK hinting from ASS.
    """
    def __init__(self):
        self.lib = ctypes.CDLL('libass.so.9')
        self.lib.ass_library_init.restype = ctypes.c_void_p
        self.lib.ass_renderer_init.argtypes = [ctypes.c_void_p]
        self.lib.ass_renderer_init.restype = ctypes.c_void_p
        self.lib.ass_set_frame_size.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int]
        self.lib.ass_set_fonts.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
        self.lib.ass_read_memory.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_size_t, ctypes.c_char_p]
        self.lib.ass_read_memory.restype = ctypes.c_void_p
        self.lib.ass_render_frame.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_longlong, ctypes.POINTER(ctypes.c_int)]
        self.lib.ass_render_frame.restype = ctypes.POINTER(AssImage)
        self.lib.ass_free_track.argtypes = [ctypes.c_void_p]
        self.library = self.lib.ass_library_init()
        self.renderer = self.lib.ass_renderer_init(self.library)
        if not self.library or not self.renderer:
            fail('无法初始化 libass 文字栅格器。')
        self.lib.ass_set_fonts(self.renderer, None, b'Noto Sans CJK SC', 1, None, 1)

    @staticmethod
    def escape(value):
        return str(value or '').replace('\\', '\\\\').replace('{', '\\{').replace('}', '\\}').replace('\n', '\\N')

    @staticmethod
    def ass_color(value):
        red, green, blue, alpha = rgba(value, 1)
        return '&H%02X%02X%02X%02X&' % (255 - alpha, blue, green, red)

    @staticmethod
    def drawing_color(value, fallback='#ffffff'):
        """Return the exact \1c/\1a form used by legacy ASS vector lines."""
        match = __import__('re').match(r'^&H([0-9a-fA-F]{6}|[0-9a-fA-F]{8})&$', str(value or ''))
        if match:
            raw = match.group(1).upper()
            if len(raw) == 8:
                return r'\1c&H%s&\1a&H%s&' % (raw[2:], raw[:2])
            return r'\1c&H%s&' % raw
        return r'\1c%s&' % LibassTextRenderer.ass_color(value or fallback)

    def render_script(self, script, width, height):
        encoded = script.encode('utf-8')
        track = self.lib.ass_read_memory(self.library, encoded, len(encoded), None)
        if not track:
            fail('libass 无法读取文字纹理脚本。')
        try:
            self.lib.ass_set_frame_size(self.renderer, width, height)
            changed = ctypes.c_int(0)
            image_ptr = self.lib.ass_render_frame(self.renderer, track, 0, ctypes.byref(changed))
            output = Image.new('RGBA', (width, height), (0, 0, 0, 0))
            while image_ptr:
                item = image_ptr.contents
                if item.w > 0 and item.h > 0 and item.bitmap:
                    raw = ctypes.string_at(item.bitmap, item.stride * item.h)
                    coverage = Image.frombytes('L', (item.w, item.h), raw, 'raw', 'L', item.stride, 1)
                    color = item.color
                    red, green, blue = (color >> 24) & 255, (color >> 16) & 255, (color >> 8) & 255
                    transparency = color & 255
                    if transparency:
                        coverage = coverage.point(lambda value: value * (255 - transparency) // 255)
                    glyph = Image.new('RGBA', (item.w, item.h), (red, green, blue, 0))
                    glyph.putalpha(coverage)
                    output.alpha_composite(glyph, (item.dst_x, item.dst_y))
                image_ptr = item.next
            return output
        finally:
            self.lib.ass_free_track(track)

    def render(self, props, style, width, height, offset_x=0.0, offset_y=0.0):
        family = str(props.get('fontFamily') or 'Noto Sans CJK SC').replace(',', ' ').strip() or 'Noto Sans CJK SC'
        size = max(1, number(props.get('fontSize'), 20))
        bold = -1 if number(props.get('fontWeight'), 400) >= 600 else 0
        stroke = max(0, number(style.get('strokeWidth'), 0))
        primary = self.ass_color(style.get('fill') or '#ffffff')
        outline = self.ass_color(style.get('stroke') or '#000000')
        content = str(props.get('assText') or self.escape(props.get('text')))
        anchor = props.get('assAnchor') or {}
        alignment = (5 if props.get('align') == 'center' else 4) if anchor else 7
        offset_x += number(anchor.get('x'))
        offset_y += number(anchor.get('y'))
        script = '''[Script Info]
ScriptType: v4.00+
PlayResX: %d
PlayResY: %d
[V4+ Styles]
Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding
Style: SceneText,%s,%.4f,%s,&H00000000&,%s,&H00000000&,%d,0,0,0,100,100,0,0,1,%.4f,0,7,0,0,0,1
[Events]
Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text
Dialogue: 0,0:00:00.00,0:00:01.00,SceneText,,0,0,0,,{\\an%d\\pos(%.4f,%.4f)\\bord%.4f\\shad0}%s
''' % (width, height, family, size, primary, outline, bold, stroke, alignment, offset_x, offset_y, stroke, content)
        return self.render_script(script, width, height)

    def render_drawings(self, drawings, width, height):
        lines = [
            '[Script Info]', 'ScriptType: v4.00+', 'PlayResX: %d' % width, 'PlayResY: %d' % height,
            '[V4+ Styles]',
            'Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding',
            'Style: SceneShape,Arial,24,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1',
            '[Events]', 'Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text'
        ]
        for drawing in drawings:
            path = str(drawing.get('path') or '').strip()
            if not path:
                continue
            layer = max(0, int(number(drawing.get('layer'), 0)))
            x, y = number(drawing.get('x')), number(drawing.get('y'))
            tags = r'{\an7\p1\pos(%s,%s)\bord0\shad0%s}' % (x, y, self.drawing_color(drawing.get('color')))
            lines.append('Dialogue: %d,0:00:00.00,0:00:01.00,SceneShape,,0,0,0,,%s%s' % (layer, tags, path))
        return self.render_script('\n'.join(lines) + '\n', width, height)


try:
    LIBASS_TEXT = LibassTextRenderer()
except Exception:
    # Keep the helper usable on a deliberately minimal recovery image.  The
    # runtime probe/conformance gate will keep this fallback out of production.
    LIBASS_TEXT = None


def rasterize_texture(entry):
    frame = entry.get('frame') or {}
    props = entry.get('props') or {}
    style = entry.get('style') or {}
    width = max(2, math.ceil(number(frame.get('width'), 2)))
    height = max(2, math.ceil(number(frame.get('height'), 2)))
    image = Image.new('RGBA', (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    kind = str(entry.get('type') or '')
    if kind == 'Text':
        font_size = max(1, number(props.get('fontSize'), 20))
        stroke = max(0, round(number(style.get('strokeWidth'), 0)))
        if LIBASS_TEXT and (entry.get('_legacyAssMetrics') or 'assText' in props):
            # The CUDA callback places Scene objects at rounded NV12 pixels,
            # while the ASS oracle rasterises at fractional \pos coordinates.
            # Preserve that residual phase inside the libass texture so glyph
            # coverage does not jump a third of a pixel from the oracle.
            phase_x = number(frame.get('x')) - math.floor(number(frame.get('x')) + 0.5)
            phase_y = number(frame.get('y')) - math.floor(number(frame.get('y')) + 0.5)
            image = LIBASS_TEXT.render(props, style, width, height, phase_x, phase_y)
        else:
            font = font_for(props, font_size)
            text = str(props.get('text') or '')
            # Scene uses CSS/FreeType pixel sizes. ASS uses Windows font
            # height metrics, which shrank modern glyphs by roughly one third.
            # drawtext's y=0 refers to the glyph top, not Pillow's ascender.
            top = draw.multiline_textbbox((0, 0), text, font=font, spacing=0)[1]
            draw.multiline_text((0, -top), text, font=font,
                                fill=rgba(style.get('fill'), 1), stroke_width=stroke, stroke_fill=rgba(style.get('stroke'), 1), spacing=0)
    elif kind == 'Image':
        source = str((entry.get('asset') or {}).get('path') or '')
        # Static bitmap texture: preserve transparency and the whole image.
        with Image.open(source) as bitmap:
            bitmap.seek(0)
            bitmap = bitmap.convert('RGBA')
            if props.get('objectFit') == 'contain':
                ratio = min(width / bitmap.width, height / bitmap.height)
                fitted = bitmap.resize((max(1, round(bitmap.width * ratio)), max(1, round(bitmap.height * ratio))), Image.Resampling.LANCZOS)
                image.alpha_composite(fitted, ((width - fitted.width) // 2, (height - fitted.height) // 2))
            else:
                image = bitmap.resize((width, height), Image.Resampling.LANCZOS)
    elif kind == 'Avatar':
        vector = props.get('vector') if props.get('role') == 'legacy-ass-avatar-vector' else None
        drawings = props.get('assDrawings') if isinstance(props.get('assDrawings'), list) else None
        if drawings and LIBASS_TEXT:
            image = LIBASS_TEXT.render_drawings(drawings, width, height)
            source = ''
        elif isinstance(vector, dict):
            ring_inset = max(0, number(vector.get('ringInset'), 0))
            inner_size = max(1, width - ring_inset * 2)
            draw.ellipse((0, 0, width - 1, height - 1), fill=ass_rgba(vector.get('outer')))
            draw.ellipse((ring_inset, ring_inset, ring_inset + inner_size - 1, ring_inset + inner_size - 1), fill=ass_rgba(vector.get('inner')))
            head_size = max(1, number(vector.get('headSize'), width * 0.29))
            head_x, head_y = (width - head_size) / 2, height * 0.21
            draw.ellipse((head_x, head_y, head_x + head_size - 1, head_y + head_size - 1), fill=ass_rgba(vector.get('softWhite')))
            shoulders_width = max(1, number(vector.get('shouldersWidth'), width * 0.64))
            shoulders_height = max(1, number(vector.get('shouldersHeight'), height * 0.3))
            shoulders_x, shoulders_y = (width - shoulders_width) / 2, height * 0.58
            draw.rounded_rectangle((shoulders_x, shoulders_y, shoulders_x + shoulders_width - 1, shoulders_y + shoulders_height - 1), radius=shoulders_height / 2, fill=ass_rgba(vector.get('softWhite')))
            source = ''
        else:
            source = str((entry.get('asset') or {}).get('path') or '')
        if not vector:
            try:
                avatar = Image.open(source).convert('RGBA')
                edge = min(avatar.width, avatar.height)
                avatar = avatar.crop(((avatar.width - edge) // 2, (avatar.height - edge) // 2,
                                      (avatar.width + edge) // 2, (avatar.height + edge) // 2)).resize((width, height), Image.Resampling.LANCZOS)
                mask = Image.new('L', (width, height), 0)
                ImageDraw.Draw(mask).ellipse((0, 0, width - 1, height - 1), fill=255)
                image.alpha_composite(avatar)
                image.putalpha(mask)
            except Exception:
                draw.ellipse((0, 0, width - 1, height - 1), fill=rgba(style.get('fill') or '#707070', 1))
    else:
        drawing = str(props.get('assDrawing') or '').strip()
        if drawing and LIBASS_TEXT:
            image = LIBASS_TEXT.render_drawings([{'path': drawing, 'color': props.get('assColor')}], width, height)
        else:
            radius = max(0, min(min(width, height) // 2, round(number(style.get('cornerRadius'), 0))))
            draw.rounded_rectangle((0, 0, width - 1, height - 1), radius=radius, fill=rgba(style.get('fill'), 1))
    shadow = style.get('shadow') if isinstance(style.get('shadow'), dict) else None
    if shadow and number(shadow.get('opacity'), 0) > 0:
        blur = max(0, number(shadow.get('blur'), 0))
        alpha = image.getchannel('A').filter(ImageFilter.GaussianBlur(blur))
        shadow_image = Image.new('RGBA', image.size, rgba(shadow.get('color') or '#000000', 1))
        shadow_image.putalpha(alpha.point(lambda value: int(value * number(shadow.get('opacity'), 0))))
        image = Image.alpha_composite(shadow_image, image)
    return image, width, height


def draw_texture(entry, work_dir):
    image, width, height = rasterize_texture(entry)
    target = os.path.join(work_dir, 'scene-' + str(entry.get('id') or 'object').replace('/', '_') + '.png')
    image.save(target, 'PNG')
    return target, width, height


def texture_key(entry, asset_versions=None):
    # Absolute position/time/animation are applied by CUDA. Text's fractional
    # phase is baked by libass and must remain in the pixel identity.
    frame = entry.get('frame') or {}
    phase = [number(frame.get(axis)) - math.floor(number(frame.get(axis)) + 0.5)
             for axis in ('x', 'y')] if entry.get('type') == 'Text' else []
    asset = entry.get('asset') or {}
    asset_path = str(asset.get('path') or '')
    versions = asset_versions if asset_versions is not None else {}
    if asset_path not in versions:
        try:
            stat = os.stat(asset_path)
            versions[asset_path] = [asset_path, stat.st_size, stat.st_mtime_ns]
        except OSError:
            versions[asset_path] = [asset_path, 'missing']
    asset_version = versions[asset_path]
    value = [entry.get('type'), frame.get('width'), frame.get('height'), phase,
             entry.get('props'), entry.get('style'), asset_version]
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()


def clamp(value, minimum, maximum):
    return max(minimum, min(maximum, value))


def scene_state(entry, at, texture_width, texture_height, ordered_animations=None):
    frame = entry.get('frame') or {}
    style = entry.get('style') or {}
    state = {
        'x': number(frame.get('x')), 'y': number(frame.get('y')),
        'width': texture_width, 'height': texture_height,
        'alpha': number(style.get('opacity'), 1)
    }
    if ordered_animations is None:
        ordered_animations = sorted(entry.get('animations') or [], key=lambda item: (number(item.get('start')), number(item.get('end'))))
    for animation in ordered_animations:
        start, end = number(animation.get('start')), max(number(animation.get('start')) + 0.0001, number(animation.get('end')))
        # A future fade-out must not replace the active fade-in with its
        # starting alpha. All properties share Scene's hold-until-start rule.
        if at < start:
            break
        progress = clamp((at - start) / (end - start), 0, 1)
        kind = str(animation.get('type') or '')
        if kind == 'Move':
            for axis in ('x', 'y'):
                begin = number((animation.get('from') or {}).get(axis), state[axis])
                finish = number((animation.get('to') or {}).get(axis), begin)
                state[axis] = begin + (finish - begin) * progress
        elif kind == 'Fade':
            begin = number(animation.get('from'), 1)
            finish = number(animation.get('to'), begin)
            state['alpha'] *= begin + (finish - begin) * progress
        elif kind == 'Scale':
            for axis, key in [('x', 'width'), ('y', 'height')]:
                begin = number((animation.get('from') or {}).get(axis), 1)
                finish = number((animation.get('to') or {}).get(axis), begin)
                state[key] *= begin + (finish - begin) * progress
    return state


def scene_texture_entries(scene):
    legacy_metrics = (scene.get('style') or {}).get('preset') in ('h5-card', 'bubble', 'minimal')
    return [dict(entry, _legacyAssMetrics=legacy_metrics) for entry in scene.get('objects') or []]


def prepare_cuda_timeline(request, work_dir):
    """Pre-render Scene assets once and emit GPU-friendly linear time spans.

    The manifest is TSV rather than JSON so the private GStreamer element has
    no JSON parser dependency. Each row is a piecewise-linear interval:
    start/end, x/y/size/alpha at both ends, then a cached RGBA texture path.
    """
    rows = []
    timeline_offset = max(0, number(request.get('timelineOffsetSec'), 0))
    entries = sorted(scene_texture_entries(request['scene']), key=lambda item: number(item.get('zIndex')))
    report_preparation = request.get('reportPreparation') is True
    preparation_started = GLib.get_monotonic_time() if report_preparation else 0
    last_reported = preparation_started
    textures = {}
    asset_versions = {}
    texture_bytes = 0
    def report_preparation_progress(prepared, force=False):
        nonlocal last_reported
        if not report_preparation:
            return
        now = GLib.get_monotonic_time()
        if not force and now - last_reported < 250000:
            return
        print(json.dumps({'nativeNvmmPreparing': {
            'objectsPrepared': prepared,
            'objectCount': len(entries),
            'timelineRows': len(rows),
            'uniqueTextures': len(textures),
            'textureBytes': texture_bytes,
            'wallSeconds': max(0.0, (now - preparation_started) / GLib.USEC_PER_SEC)
        }}, ensure_ascii=False), flush=True)
        last_reported = now
    report_preparation_progress(0, force=True)
    for entry_index, entry in enumerate(entries, start=1):
        style = entry.get('style') or {}
        key = texture_key(entry, asset_versions)
        cached = textures.get(key)
        if cached is None:
            image, texture_width, texture_height = rasterize_texture(entry)
            raw_path = os.path.join(work_dir, 'texture-' + key + '.rgba')
            data = image.tobytes()
            reserve = max(2 * 1024 ** 3, len(data))
            if shutil.disk_usage(work_dir).free < len(data) + reserve:
                fail('Scene 纹理临时盘空间不足，已停止准备并保留源录像。')
            with open(raw_path, 'wb') as handle:
                handle.write(data)
            texture_bytes += len(data)
            textures[key] = (raw_path, texture_width, texture_height)
        else:
            raw_path, texture_width, texture_height = cached
        scene_start, scene_end = number(entry.get('start')), max(number(entry.get('start')) + 0.0001, number(entry.get('end')))
        points = {scene_start, scene_end}
        animations = sorted(entry.get('animations') or [], key=lambda item: (number(item.get('start')), number(item.get('end'))))
        for animation in animations:
            points.add(clamp(number(animation.get('start'), scene_start), scene_start, scene_end))
            points.add(clamp(number(animation.get('end'), scene_end), scene_start, scene_end))
        ordered = sorted(points)
        final = scene_state(entry, ordered[0], texture_width, texture_height, animations)
        for left, right in zip(ordered, ordered[1:]):
            initial = final
            final = scene_state(entry, right, texture_width, texture_height, animations)
            clip = style.get('clip') if isinstance(style.get('clip'), dict) else {}
            clip_width = number(clip.get('width'), -1)
            clip_height = number(clip.get('height'), -1)
            row_start, row_end = left + timeline_offset, right + timeline_offset
            if entry.get('_legacyAssMetrics'):
                # The compatibility oracle's assTime() floors to centiseconds.
                # A fractional video lead otherwise shifts a moving, wrapped
                # card by several pixels relative to that same ASS geometry.
                row_start = math.floor(row_start * 100 + 1e-7) / 100
                row_end = math.floor(row_end * 100 + 1e-7) / 100
                if row_end <= row_start:
                    continue
            rows.append([row_start, row_end, initial['x'], initial['y'], initial['width'], initial['height'], initial['alpha'],
                         final['x'], final['y'], final['width'], final['height'], final['alpha'], raw_path, texture_width, texture_height,
                         number(clip.get('x'), 0), number(clip.get('y'), 0), clip_width, clip_height])
        report_preparation_progress(entry_index, force=entry_index == len(entries))
    manifest = os.path.join(work_dir, 'scene-cuda.timeline.tsv')
    with open(manifest, 'w', encoding='utf-8') as handle:
        for row in rows:
            handle.write('\t'.join(str(item) for item in row) + '\n')
    request['_textureStats'] = {'uniqueTextures': len(textures), 'objectCount': len(entries), 'textureBytes': texture_bytes,
                                'timelineRows': len(rows), 'prepareWallSeconds': (GLib.get_monotonic_time() - preparation_started) / GLib.USEC_PER_SEC if preparation_started else None}
    return manifest


def animation_values(entry, field, base, start, end, scale=False):
    points = [(0, base), (max(0, start - 0.0001), base), (start, base), (end, base)]
    for animation in entry.get('animations') or []:
        if str(animation.get('type')) != field:
            continue
        at = number(animation.get('start'), start)
        until = max(at + 0.0001, number(animation.get('end'), at + 0.0001))
        if field == 'Fade':
            before = number(animation.get('from'), base)
            after = number(animation.get('to'), before)
        else:
            axis = 'x' if field in ('Move', 'Scale') else 'x'
            before = number((animation.get('from') or {}).get(axis), base)
            after = number((animation.get('to') or {}).get(axis), before)
        points.extend([(at, before), (until, after)])
    return sorted(points, key=lambda item: item[0])


def state_points(entry, key, base, start, end, dimension=False):
    if key == 'alpha':
        # GStreamer replaces a value when two control points share a time.
        # Evaluate once at each boundary, including clipped fade endpoints.
        times = {start, end}
        for animation in entry.get('animations') or []:
            if animation.get('type') == 'Fade':
                for boundary in ('start', 'end'):
                    times.add(clamp(number(animation.get(boundary)), start, end))
        values = {0: 0, max(0, start - 0.0001): 0, end + 0.0001: 0}
        for at in times:
            values[at] = scene_state(entry, at, 1, 1)['alpha']
        return sorted(values.items())
    points = [(0, base), (max(0, start - 0.0001), base), (start, base), (end, base)]
    for animation in entry.get('animations') or []:
        kind = str(animation.get('type') or '')
        if key in ('x', 'y') and kind == 'Move':
            points.extend([(number(animation.get('start'), start), number((animation.get('from') or {}).get(key), base)),
                           (number(animation.get('end'), end), number((animation.get('to') or {}).get(key), base))])
        elif key in ('width', 'height') and kind == 'Scale':
            axis = 'x' if key == 'width' else 'y'
            points.extend([(number(animation.get('start'), start), base * number((animation.get('from') or {}).get(axis), 1)),
                           (number(animation.get('end'), end), base * number((animation.get('to') or {}).get(axis), 1))])
    return sorted(points, key=lambda item: item[0])


def bind_property(pad, name, points, integer=False):
    source = GstController.InterpolationControlSource.new()
    source.set_property('mode', GstController.InterpolationMode.LINEAR)
    for seconds, value in points:
        source.set(int(max(0, seconds) * Gst.SECOND), int(round(value)) if integer else float(value))
    binding = GstController.DirectControlBinding.new(pad, name, source)
    pad.add_control_binding(binding)


def make_element(factory, name):
    element = Gst.ElementFactory.make(factory, name)
    if not element:
        fail('缺少 GStreamer 元件：' + factory)
    return element


def link_many(*elements):
    return all(left.link(right) for left, right in zip(elements, elements[1:]))


def create_pipeline(request, work_dir):
    output = request['output']
    width, height, fps = int(output['width']), int(output['height']), number(output['fps'], 30)
    overlay_frames = max(1, math.ceil(number((request.get('input') or {}).get('duration'), 2) * fps) + 1)
    codec = str(output.get('codec') or '')
    encoder = 'nvv4l2h265enc' if 'hevc' in codec or 'h265' in codec else 'nvv4l2h264enc'
    parser = 'h265parse' if encoder == 'nvv4l2h265enc' else 'h264parse'
    pipeline = Gst.Pipeline.new('br2k-gpu-scene')
    base = make_element('appsrc', 'base')
    base.set_property('format', Gst.Format.TIME)
    base.set_property('is-live', True)
    base.set_property('block', True)
    base.set_property('caps', Gst.Caps.from_string('video/x-raw,format=I420,width=%d,height=%d,framerate=%s' % (width, height, fps_caps(fps))))
    upload = make_element('glupload', 'base-upload')
    mixer = make_element('glvideomixer', 'scene-mixer')
    download = make_element('gldownload', 'scene-download')
    convert = make_element('videoconvert', 'scene-convert')
    raw_caps = make_element('capsfilter', 'scene-i420')
    raw_caps.set_property('caps', Gst.Caps.from_string('video/x-raw,format=I420,width=%d,height=%d,framerate=%s' % (width, height, fps_caps(fps))))
    nvvidconv = make_element('nvvidconv', 'scene-nvvidconv')
    nv_caps = make_element('capsfilter', 'scene-nvmm')
    nv_caps.set_property('caps', Gst.Caps.from_string('video/x-raw(memory:NVMM),format=NV12,width=%d,height=%d,framerate=%s' % (width, height, fps_caps(fps))))
    encode = make_element(encoder, 'scene-encode')
    encode.set_property('bitrate', max(1000000, int(number(output.get('bitrate'), 15000000))))
    parse = make_element(parser, 'scene-parse')
    sink = make_element('filesink', 'scene-output')
    sink.set_property('location', output['path'])
    for element in [base, upload, mixer, download, convert, raw_caps, nvvidconv, nv_caps, encode, parse, sink]:
        pipeline.add(element)
    if not link_many(base, upload): fail('无法连接 base 到 GL upload。')
    base_pad = mixer.get_request_pad('sink_%u')
    if not upload.get_static_pad('src').link(base_pad) == Gst.PadLinkReturn.OK: fail('无法连接 base 到 GL mixer。')
    if not link_many(mixer, download, convert, raw_caps, nvvidconv, nv_caps, encode, parse, sink): fail('无法连接 GL → NVMM → nvv4l2 管线。')

    for index, entry in enumerate(scene_texture_entries(request['scene'])):
        texture, texture_width, texture_height = draw_texture(entry, work_dir)
        source = make_element('filesrc', 'overlay-file-%d' % index)
        source.set_property('location', texture)
        png = make_element('pngdec', 'overlay-png-%d' % index)
        freeze = make_element('imagefreeze', 'overlay-freeze-%d' % index)
        # Each cached texture must finish with the base video.  Unlimited
        # imagefreeze sources keep glvideomixer alive forever after stdin EOF.
        freeze.set_property('num-buffers', overlay_frames)
        rate = make_element('videorate', 'overlay-rate-%d' % index)
        caps = make_element('capsfilter', 'overlay-caps-%d' % index)
        caps.set_property('caps', Gst.Caps.from_string('video/x-raw,format=RGBA,framerate=%s' % fps_caps(fps)))
        item_upload = make_element('glupload', 'overlay-upload-%d' % index)
        queue = make_element('queue', 'overlay-queue-%d' % index)
        for element in [source, png, freeze, rate, caps, item_upload, queue]: pipeline.add(element)
        if not link_many(source, png, freeze, rate, caps, item_upload, queue): fail('无法连接 Scene 对象纹理 ' + str(index))
        pad = mixer.get_request_pad('sink_%u')
        if queue.get_static_pad('src').link(pad) != Gst.PadLinkReturn.OK: fail('无法加入 Scene 对象纹理 ' + str(index))
        frame = entry.get('frame') or {}
        style = entry.get('style') or {}
        start, end = number(entry.get('start')), number(entry.get('end'))
        bind_property(pad, 'xpos', state_points(entry, 'x', number(frame.get('x')), start, end), True)
        bind_property(pad, 'ypos', state_points(entry, 'y', number(frame.get('y')), start, end), True)
        bind_property(pad, 'width', state_points(entry, 'width', texture_width, start, end, True), True)
        bind_property(pad, 'height', state_points(entry, 'height', texture_height, start, end, True), True)
        bind_property(pad, 'alpha', state_points(entry, 'alpha', number(style.get('opacity'), 1), start, end), False)
        pad.set_property('zorder', max(0, min(10000, int(number(entry.get('zIndex')) + 1))))
    return pipeline, base


def create_cuda_nvmm_pipeline(request, work_dir):
    output = request['output']
    width, height, fps = int(output['width']), int(output['height']), number(output['fps'], 30)
    codec = str(output.get('codec') or '')
    encoder = 'nvv4l2h265enc' if 'hevc' in codec or 'h265' in codec else 'nvv4l2h264enc'
    parser = 'h265parse' if encoder == 'nvv4l2h265enc' else 'h264parse'
    timeline = prepare_cuda_timeline(request, work_dir)
    if not os.path.isfile(CUDA_SCENE_CUSTOMER_LIBRARY):
        fail('缺少 Jetson CUDA Scene 客户端库：' + CUDA_SCENE_CUSTOMER_LIBRARY)
    # The callback ABI exposes EGLImage but not GstBuffer PTS. Raw I420 has
    # already lost source PTS at the FFmpeg boundary, so the helper's exact
    # frame-index/FPS time base is passed explicitly to the CUDA library.
    os.environ['BR2K_CUDA_SCENE_TIMELINE'] = timeline
    os.environ['BR2K_CUDA_SCENE_FPS'] = str(fps)
    pipeline = Gst.Pipeline.new('br2k-cuda-nvmm-scene')
    base = make_element('appsrc', 'base')
    base.set_property('format', Gst.Format.TIME)
    # File export is finite. A live appsrc can block Python in push-buffer
    # before nvv4l2 starts consuming its first queued frame.
    base.set_property('is-live', False)
    # The finite exporter controls completion with EOS. Never let a full
    # appsrc queue stall the Python producer before it can submit that EOS.
    base.set_property('block', False)
    base.set_property('caps', Gst.Caps.from_string('video/x-raw,format=I420,width=%d,height=%d,framerate=%s' % (width, height, fps_caps(fps))))
    convert = make_element('nvvidconv', 'scene-nvvidconv')
    nv_caps = make_element('capsfilter', 'scene-nvmm')
    nv_caps.set_property('caps', Gst.Caps.from_string('video/x-raw(memory:NVMM),format=NV12,width=%d,height=%d,framerate=%s' % (width, height, fps_caps(fps))))
    composite = make_element('nvivafilter', 'scene-cuda-composite')
    composite.set_property('cuda-process', True)
    composite.set_property('customer-lib-name', CUDA_SCENE_CUSTOMER_LIBRARY)
    out_caps = make_element('capsfilter', 'scene-cuda-nvmm')
    out_caps.set_property('caps', Gst.Caps.from_string('video/x-raw(memory:NVMM),format=NV12,width=%d,height=%d,framerate=%s' % (width, height, fps_caps(fps))))
    encode = make_element(encoder, 'scene-encode')
    encode.set_property('bitrate', max(1000000, int(number(output.get('bitrate'), 15000000))))
    parse = make_element(parser, 'scene-parse')
    sink = make_element('filesink', 'scene-output')
    sink.set_property('location', output['path'])
    elements = [base, convert, nv_caps, composite, out_caps, encode, parse]
    if str(output.get('container') or '').lower() == 'mkv':
        mux = make_element('matroskamux', 'scene-mux')
        mux.set_property('streamable', True)
        elements.append(mux)
    elements.append(sink)
    for element in elements: pipeline.add(element)
    if not link_many(*elements): fail('无法连接 I420 → NVMM → nvivafilter CUDA Scene → nvv4l2 管线。')
    return pipeline, base


def check_request(request):
    if request.get('protocol') != PROTOCOL: fail('不支持的 GPU Scene 协议。')
    if request.get('backend') not in ('gl-gstreamer', 'cuda-gstreamer'): fail('此 helper 不支持所选 GPU 后端。')
    if not request.get('output', {}).get('path'): fail('缺少输出路径。')
    if not isinstance(request.get('scene', {}).get('objects'), list): fail('缺少 Scene 对象。')


def render(request, input_stream=None):
    check_request(request)
    output = request['output']
    frame_size = int(output['width']) * int(output['height']) * 3 // 2
    work_dir = tempfile.mkdtemp(prefix='br2k-scene-gpu-')
    pipeline = None
    try:
        pipeline, base = (create_cuda_nvmm_pipeline(request, work_dir) if request.get('backend') == 'cuda-gstreamer' else create_pipeline(request, work_dir))
        if pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE: fail('无法启动 GPU Scene 管线。')
        frame_index = 0
        stream = input_stream or sys.stdin.buffer
        pending = b''
        while True:
            chunk = stream.read(frame_size - len(pending))
            if not chunk:
                if pending: fail('收到不完整 I420 帧。')
                break
            pending += chunk
            if len(pending) < frame_size:
                continue
            payload, pending = pending, b''
            buffer = Gst.Buffer.new_allocate(None, frame_size, None)
            buffer.fill(0, payload)
            buffer.pts = int(frame_index * Gst.SECOND / number(output.get('fps'), 30))
            buffer.duration = int(Gst.SECOND / number(output.get('fps'), 30))
            flow = base.emit('push-buffer', buffer)
            if flow != Gst.FlowReturn.OK: fail('GL Scene 输入被拒绝：' + str(flow))
            frame_index += 1
        expected_frames = max(1, int(math.ceil(number((request.get('input') or {}).get('duration'), 0) * number(output.get('fps'), 30))))
        if frame_index < expected_frames:
            fail('GPU Scene 仅收到 %d/%d 帧 I420 输入。' % (frame_index, expected_frames))
        base.emit('end-of-stream')
        bus = pipeline.get_bus()
        while True:
            message = bus.timed_pop_filtered(Gst.CLOCK_TIME_NONE, Gst.MessageType.ERROR | Gst.MessageType.EOS)
            if message.type == Gst.MessageType.EOS: break
            error, debug = message.parse_error()
            fail('GPU Scene GStreamer：' + str(error) + ('；' + str(debug) if debug else ''))
    finally:
        # A truncated raw producer must also stop NVIDIA worker threads.
        # Leaving the pipeline PLAYING can hang Gst.deinit() after reporting
        # the frame-count error, preventing the caller from retaining/retrying.
        if pipeline is not None:
            pipeline.set_state(Gst.State.NULL)
        shutil.rmtree(work_dir, ignore_errors=True)


def decode_native(args):
    """Seek and decode one finite source range through Jetson NVDEC.

    gst-launch has no command-line equivalent for GstElement.seek_simple().
    Keeping this tiny helper beside the Scene renderer lets every finite
    source range begin at its real timeline position while retaining
    qtdemux -> parser -> nvv4l2decoder -> nvvidconv as the decoder path.
    Raw frames leave only via the inherited fd requested by Node; no raw file
    is ever materialised on disk.
    """
    input_path = str(args.input or '')
    if not os.path.isfile(input_path): fail('原生解码输入不存在：' + input_path)
    width, height = int(args.width), int(args.height)
    # Node passes rational GStreamer caps (for example 5/1 or 60000/1001).
    # float() rejected those strings and silently used 30, over-producing
    # decoded frames and provoking a pipe close at every finite render end.
    try:
        fps = float(Fraction(str(args.fps)))
    except (ValueError, ZeroDivisionError):
        fail('原生 NVDEC 缺少有效帧率：' + str(args.fps))
    if not math.isfinite(fps) or fps <= 0:
        fail('原生 NVDEC 缺少有效帧率：' + str(args.fps))
    fps = max(1.0, fps)
    start = max(0.0, number(args.start, 0))
    duration = max(0.001, number(args.duration, 0))
    parser_factory = 'h265parse' if str(args.codec).lower() == 'hevc' else 'h264parse'
    converter = str(args.converter or 'nvvidconv')
    if converter not in ('nvvidconv', 'nvvideoconvert'): fail('不支持的 Jetson 色彩转换：' + converter)
    output_fd = int(args.output_fd)
    pipeline = Gst.Pipeline.new('br2k-native-decode')
    source = make_element('filesrc', 'source')
    source.set_property('location', input_path)
    demux = make_element('qtdemux', 'demux')
    parser = make_element(parser_factory, 'parser')
    decoder = make_element('nvv4l2decoder', 'decoder')
    convert = make_element(converter, 'convert')
    caps = make_element('capsfilter', 'i420')
    caps.set_property('caps', Gst.Caps.from_string('video/x-raw,format=I420,width=%d,height=%d' % (width, height)))
    sink = make_element('appsink', 'sink')
    sink.set_property('sync', False)
    sink.set_property('max-buffers', 4)
    sink.set_property('drop', False)
    for element in [source, demux, parser, decoder, convert, caps, sink]: pipeline.add(element)
    if not source.link(demux) or not link_many(parser, decoder, convert, caps, sink): fail('无法连接原生 NVDEC 链路。')
    linked = {'value': False}
    def on_pad_added(_demux, pad):
        if linked['value'] or not pad.get_current_caps(): return
        name = pad.get_current_caps().get_structure(0).get_name()
        if not name.startswith('video/') or parser.get_static_pad('sink').is_linked(): return
        if pad.link(parser.get_static_pad('sink')) == Gst.PadLinkReturn.OK: linked['value'] = True
    demux.connect('pad-added', on_pad_added)
    # nvv4l2decoder can wait for a downstream NVMM allocation while PAUSED on
    # some H.264 JetPack builds. Start PLAYING first, then issue the flush
    # seek; appsink provides the allocation once samples are requested below.
    if pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE: fail('无法启动原生 NVDEC 管线。')
    deadline = GLib.get_monotonic_time() + 8 * GLib.USEC_PER_SEC
    while not linked['value'] and GLib.get_monotonic_time() < deadline:
        pipeline.get_state(100 * Gst.MSECOND)
    if not linked['value']:
        pipeline.set_state(Gst.State.NULL)
        fail('原生 NVDEC 管线没有可用视频流。')
    if start > 0.0001 and not pipeline.seek_simple(Gst.Format.TIME, Gst.SeekFlags.FLUSH | Gst.SeekFlags.KEY_UNIT, int(start * Gst.SECOND)):
        pipeline.set_state(Gst.State.NULL)
        fail('qtdemux 无法定位到分段起点。')
    required_frames = max(1, int(math.ceil(duration * fps)))
    written = 0
    try:
        with os.fdopen(output_fd, 'wb', closefd=False) as output:
            while written < required_frames:
                sample = sink.emit('try-pull-sample', 5 * Gst.SECOND)
                if sample is None:
                    message = pipeline.get_bus().timed_pop_filtered(0, Gst.MessageType.ERROR | Gst.MessageType.EOS)
                    if message and message.type == Gst.MessageType.ERROR:
                        error, debug = message.parse_error()
                        fail('原生 NVDEC：' + str(error) + ('；' + str(debug) if debug else ''))
                    fail('原生 NVDEC 在 5 秒内未输出下一帧。')
                buffer = sample.get_buffer()
                ok, mapped = buffer.map(Gst.MapFlags.READ)
                if not ok: fail('无法读取 NVDEC 输出帧。')
                try:
                    expected = width * height * 3 // 2
                    if mapped.size < expected: fail('原生 NVDEC 输出帧尺寸不完整。')
                    output.write(mapped.data[:expected])
                    written += 1
                finally:
                    buffer.unmap(mapped)
            output.flush()
    finally:
        pipeline.send_event(Gst.Event.new_eos())
        pipeline.set_state(Gst.State.NULL)
    if written < required_frames:
        fail('原生 NVDEC 仅解出 %d/%d 帧。' % (written, required_frames))


def resolve_native_scene_fps(caps_text, requested_fps):
    """Unknown (0/1) decoder rates must not replace the valid Scene clock."""
    match = __import__('re').search(r'framerate=\(fraction\)(\d+)/(\d+)', caps_text)
    if match and int(match.group(1)) > 0 and int(match.group(2)) > 0:
        numerator, denominator = int(match.group(1)), int(match.group(2))
        return str(numerator) + '/' + str(denominator), numerator / denominator
    return 'unavailable', requested_fps


def probe_native_edit_list_lead(input_path):
    """Read the demuxer's real empty edit, not an inferred A/V PTS delta."""
    quoted = '"' + input_path.replace('\\', '\\\\').replace('"', '\\"') + '"'
    probe = Gst.parse_launch('filesrc location=%s ! qtdemux name=demux demux.video_0 ! fakesink name=sink sync=false' % quoted)
    clock = {'lead': 0.0, 'complete': False}
    def first_media(_pad, info):
        if info.type & Gst.PadProbeType.EVENT_DOWNSTREAM:
            event = info.get_event()
            if event and event.type == Gst.EventType.SEGMENT:
                segment = event.parse_segment()
                # qtdemux moves SEGMENT.base past a leading empty edit before
                # its first picture. B-frame reorder timestamps alone do not.
                clock['lead'] = max(0.0, segment.base / Gst.SECOND)
        elif info.type & Gst.PadProbeType.BUFFER and not clock['complete']:
            clock['complete'] = True
            probe.get_bus().post(Gst.Message.new_application(probe, Gst.Structure.new_empty('br2k-edit-clock')))
        return Gst.PadProbeReturn.OK
    probe.get_by_name('sink').get_static_pad('sink').add_probe(
        Gst.PadProbeType.EVENT_DOWNSTREAM | Gst.PadProbeType.BUFFER, first_media)
    try:
        if probe.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            fail('无法探测原生 MP4 编辑列表。')
        message = probe.get_bus().timed_pop_filtered(10 * Gst.SECOND, Gst.MessageType.APPLICATION | Gst.MessageType.ERROR | Gst.MessageType.EOS)
        if not message or message.type == Gst.MessageType.ERROR or not clock['complete']:
            fail('无法读取原生 MP4 首帧的编辑列表时间。')
        return clock['lead']
    finally:
        probe.set_state(Gst.State.NULL)


def verify_native_output_storage(output_path, expected_bytes, expected_digest, report):
    """Audit persisted bytes without making a progressing SMB read look idle."""
    actual_digest = hashlib.sha256()
    actual_bytes = 0
    report({'phase': 'sync', 'verifiedBytes': 0, 'totalBytes': expected_bytes})
    with open(output_path, 'rb') as completed_file:
        os.fsync(completed_file.fileno())
        if hasattr(os, 'posix_fadvise'):
            os.posix_fadvise(completed_file.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)
        report({'phase': 'storage', 'verifiedBytes': 0, 'totalBytes': expected_bytes})
        last_report = time.monotonic()
        while True:
            data = completed_file.read(1024 * 1024)
            if not data:
                break
            actual_digest.update(data)
            actual_bytes += len(data)
            now = time.monotonic()
            # Only completed reads reset the parent's idle watchdog. A blocked
            # fsync/read still times out; no unconditional heartbeat masks it.
            if now - last_report >= 0.25:
                report({'phase': 'storage', 'verifiedBytes': actual_bytes, 'totalBytes': expected_bytes})
                last_report = now
    if actual_bytes != expected_bytes or actual_digest.digest() != expected_digest:
        report({'phase': 'storage', 'verifiedBytes': actual_bytes, 'totalBytes': expected_bytes,
                'failed': True, 'expectedSha256': expected_digest.hex(), 'actualSha256': actual_digest.hexdigest()})
        fail('工作盘输出字节与编码封装输出不一致，已拒绝发布（预期 %d 字节，回读 %d 字节）；请检查存储链路。' % (expected_bytes, actual_bytes))
    report({'phase': 'storage', 'verifiedBytes': actual_bytes, 'totalBytes': expected_bytes, 'complete': True})


def render_native_nvmm(request):
    """Decode, composite and encode entirely in NVMM for one finite request."""
    check_request(request)
    if request.get('backend') != 'cuda-gstreamer': fail('原生零拷贝仅支持 cuda-gstreamer。')
    source = request.get('input') or {}
    output = request.get('output') or {}
    has_scene_objects = bool(scene_texture_entries(request['scene']))
    input_path = str(source.get('path') or '')
    if not os.path.isfile(input_path): fail('原生零拷贝输入不存在：' + input_path)
    width, height, fps = int(output['width']), int(output['height']), number(output.get('fps'), 30)
    _, scene_fps = resolve_native_scene_fps('framerate=(fraction)' + str(source.get('sourceFrameRate') or ''), fps)
    # A container average can be slightly above 60 even on a 60/1 source.
    # Use the source clock for the black lead too; NVENC rejects >60 caps.
    fps = scene_fps
    codec = str(source.get('codec') or '').lower()
    parser_factory = 'h265parse' if codec in ('hevc', 'h265') else 'h264parse'
    encoder = 'nvv4l2h265enc' if ('hevc' in str(output.get('codec') or '') or 'h265' in str(output.get('codec') or '')) else 'nvv4l2h264enc'
    parser_out = 'h265parse' if encoder == 'nvv4l2h265enc' else 'h264parse'
    start, duration = max(0, number(source.get('startTime'), 0)), max(0.001, number(source.get('duration'), 0.001))
    # `timelineOffsetSec` is the exact leading-video gap used by the canonical
    # Scene Graph path. It must be physical media here, not just a shift of
    # the CUDA texture timeline: the final audio mux starts at t=0 too.
    # Convert the already frame-aligned request value into a finite number of
    # black NVMM frames so the elementary H26x stream begins at PTS zero and
    # its first source frame begins at the same clock as the original audio.
    edit_list_lead_sec = max(0.0, probe_native_edit_list_lead(input_path) - start)
    leading_video_sec = min(duration, max(edit_list_lead_sec, number(request.get('timelineOffsetSec'), 0)))
    leading_video_frames = max(0, int(round(leading_video_sec * fps)))
    # A video stream can only represent the lead in whole frames. Make CUDA's
    # texture timeline use that exact materialized duration too; otherwise a
    # 1.019-second request at 30 fps would draw UI about 14 ms before the
    # first non-black video frame.
    materialized_lead_sec = leading_video_frames / fps if leading_video_frames else 0
    def launch_quote(value):
        return '"' + str(value).replace('\\', '\\\\').replace('"', '\\"') + '"'
    work_dir = tempfile.mkdtemp(prefix='br2k-native-nvmm-', dir=request.get('scratchDirectory') or None)
    pipeline = None
    try:
        timeline_request = dict(request)
        timeline_request['output'] = dict(output, fps=fps)
        # Captured Scene events already use the recording's media clock. A
        # container empty edit is part of that clock, not an extra Scene delay.
        # concat adjust-base=false retains each source picture's media PTS.
        # The black lead fills that clock; it does not move the source or its
        # Scene events. Rounding a 5 ms lead to a frame and subtracting the
        # edit again shifted moving glyphs even though the PTS bridge passed.
        timeline_request['timelineOffsetSec'] = 0.0
        timeline_request['reportPreparation'] = True
        timeline = prepare_cuda_timeline(timeline_request, work_dir)
        os.environ['BR2K_CUDA_SCENE_TIMELINE'] = timeline
        os.environ['BR2K_CUDA_SCENE_FPS'] = str(scene_fps)
        # Let GStreamer's delayed-link machinery bind qtdemux.video_0 before
        # streaming begins. This is the same graph syntax that succeeds under
        # gst-launch; hand-written pad-added linkage could admit one frame and
        # then stall the decoder on JetPack 6.2.
        # Do not force a rounded UI fps (for example 59.99) into the native
        # decoder caps.  qtdemux/nvv4l2decoder exposes the stream's own exact
        # rational rate; constraining it to a decimal approximation makes the
        # demux pad fail with "not-linked" before CUDA receives a frame.
        caps = 'video/x-raw(memory:NVMM),format=NV12,width=%d,height=%d' % (width, height)
        source_branch = (
            'filesrc name=source location=%s ! qtdemux name=demux demux.video_0 ! %s name=parser ! '
            'nvv4l2decoder name=decoder ! nvvidconv name=nvmm-rewrap ! %s'
        ) % (launch_quote(input_path), parser_factory, caps)
        output_container = str(output.get('container') or '').lower()
        output_sink = 'filesink name=output async=false location=%s' % launch_quote(output['path'])
        if output_container == 'mkv':
            # nvivafilter currently assigns an incorrect synthetic clock to
            # its output on some JetPack releases.  The pad probe below
            # restores NVDEC's PTS before this muxer sees each frame.
            # Sequential Matroska avoids seek/backpatch writes on CIFS and lets
            # us compare the exact mux output bytes with the completed file.
            output_sink = 'matroskamux name=output-mux streamable=true ! ' + output_sink
        encoder_branch = (
            '%s ! %s ! '
            'capssetter caps="video/x-raw,framerate=%s" ! '
            '%s name=encode bitrate=%d ! %s name=parse ! %s'
        ) % (('nvivafilter name=cuda-scene cuda-process=true customer-lib-name=' + launch_quote(CUDA_SCENE_CUSTOMER_LIBRARY))
             if has_scene_objects else 'identity name=cuda-scene', caps, fps_caps(fps), encoder,
             max(1000000, int(number(output.get('bitrate'), 15000000))), parser_out, output_sink)
        if leading_video_frames:
            # concat adjusts the source branch's segment base after the finite
            # black branch. Both inputs are NVMM/NV12 before nvivafilter, so
            # neither black frames nor decoded video are mapped through CPU.
            # This is intentionally one pipeline: appending a separate H26x
            # black stream would discard its timestamp continuity at remux.
            native_nvmm_trace('insert NVMM black lead frames=%d seconds=%.6f' % (leading_video_frames, leading_video_sec))
            launch = (
                # The decoded MP4 branch already carries the recording's
                # media-origin PTS (for example its first picture is 1.019s).
                # Re-basing it after the black source would add that gap a
                # second time and final mux would trim the lead away.
                'concat name=timeline_lead adjust-base=false ! queue ! %s '
                'videotestsrc name=black-lead pattern=black num-buffers=%d timestamp-offset=%d ! '
                'video/x-raw,format=I420,width=%d,height=%d,framerate=%s ! nvvidconv ! %s ! queue ! timeline_lead. '
                '%s ! queue ! timeline_lead.'
            ) % (encoder_branch, leading_video_frames, int(start * Gst.SECOND), width, height, fps_caps(fps), caps, source_branch)
        else:
            launch = source_branch + ' ! ' + encoder_branch
        native_nvmm_trace('pipeline=' + launch)
        try:
            pipeline = Gst.parse_launch(launch)
        except GLib.Error as error:
            fail('无法组装 NVDEC → CUDA Scene → NVENC：' + str(error))
        decoder = pipeline.get_by_name('decoder')
        composite = pipeline.get_by_name('cuda-scene')
        encode = pipeline.get_by_name('encode')
        if not decoder or not composite or not encode:
            fail('原生 NVMM 管线缺少必需元件。')
        # qtdemux expresses MP4 edit-list gaps in SEGMENT.base/time. Its
        # compressed PTS can start at 33ms although the actual picture starts
        # at 1.029s. Materialize media time BEFORE NVDEC creates NVMM
        # timestamp metadata; rewriting decoded buffers later cannot change
        # that metadata. Forward a zero-based segment to avoid applying the
        # edit offset again at matroskamux.
        input_clock = {'segment': None, 'forwarding': False}
        startup_gate = {'reached': False, 'seeking': False, 'located': False, 'seek_seqnum': None}
        def restore_demux_media_clock(pad, info):
            if info.type & Gst.PadProbeType.EVENT_DOWNSTREAM:
                event = info.get_event()
                if event and event.type == Gst.EventType.SEGMENT and not input_clock['forwarding']:
                    segment = event.parse_segment()
                    native_nvmm_trace('parser segment seq=%s seek=%s start=%s time=%s base=%s' % (event.get_seqnum(), startup_gate['seek_seqnum'], segment.start, segment.time, segment.base))
                    input_clock['segment'] = segment.copy()
                    if startup_gate['seeking'] and event.get_seqnum() == startup_gate['seek_seqnum']:
                        startup_gate['located'] = True
                    normalized = segment.copy()
                    normalized.start = 0
                    normalized.stop = Gst.CLOCK_TIME_NONE
                    normalized.base = 0
                    normalized.time = 0
                    normalized.offset = 0
                    input_clock['forwarding'] = True
                    try:
                        replacement = Gst.Event.new_segment(normalized)
                        replacement.set_seqnum(event.get_seqnum())
                        pad.push_event(replacement)
                    finally:
                        input_clock['forwarding'] = False
                    return Gst.PadProbeReturn.DROP
            elif info.type & Gst.PadProbeType.BUFFER and input_clock['segment']:
                buffer = info.get_buffer()
                for field in ['pts', 'dts']:
                    timestamp = getattr(buffer, field)
                    if timestamp != Gst.CLOCK_TIME_NONE:
                        # Keep one absolute media clock across FLUSH seeks.
                        # Running time re-bases post-seek packets while NVDEC
                        # may retain the original clock in its surface metadata,
                        # mixing seconds near zero with hours near the target.
                        clock = input_clock['segment'].to_stream_time(Gst.Format.TIME, timestamp)
                        if clock != Gst.CLOCK_TIME_NONE:
                            setattr(buffer, field, clock)
            return Gst.PadProbeReturn.OK
        pipeline.get_by_name('parser').get_static_pad('src').add_probe(
            Gst.PadProbeType.EVENT_DOWNSTREAM | Gst.PadProbeType.BUFFER, restore_demux_media_clock)
        # Decode warmup makes qtdemux seekable, but blocking NVDEC's output
        # exhausts its capture buffers. The demux then waits inside NVDEC
        # while holding the lock that its FLUSH seek needs: neither can move.
        # Drain and discard warmup buffers instead, before the PTS/count
        # probes. Admit the very first buffer of the new seek segment even
        # if it arrives before the synchronous seek call returns.
        startup_pad = decoder.get_static_pad('src')
        # A clip beginning inside the MP4 empty edit has no source pictures
        # to seek past. Seeking here flushes concat's already-running black
        # branch; its zero-based buffers also preceded the requested clock
        # and reached CUDA as negative drawing times. Decode from the start
        # while the finite black branch fills the requested leading interval.
        needs_segment_seek = start > 0.0001 and not leading_video_frames
        # Some Jetson encoder MP4s mark non-IDR I pictures as sync samples.
        # Seeking to the nearest such picture leaves NVDEC without reference
        # state until the next IDR. Decode a bounded preroll in NVMM, then
        # discard it before Scene/counters; never shift the requested interval.
        seek_preroll_sec = min(start, 8.0) if needs_segment_seek else 0.0
        if needs_segment_seek:
            def discard_warmup_scene_buffer(_pad, _info):
                if startup_gate['located']:
                    buffer = _info.get_buffer()
                    if buffer and buffer.pts != Gst.CLOCK_TIME_NONE and buffer.pts < int(start * Gst.SECOND):
                        return Gst.PadProbeReturn.DROP
                    native_nvmm_trace('first post-seek surface pts=' + str(_info.get_buffer().pts))
                    return Gst.PadProbeReturn.REMOVE
                if not startup_gate['reached']:
                    startup_gate['reached'] = True
                    native_nvmm_trace('startup decoded buffer drained for seek')
                return Gst.PadProbeReturn.DROP
            startup_pad.add_probe(Gst.PadProbeType.BUFFER, discard_warmup_scene_buffer)
        counters = {'decode': 0, 'scene': 0, 'encode': 0}
        negotiated_fps = {'value': ''}
        encoded_pts = {'first': None, 'end': None}
        eos_at_target = {'sent': False}
        scene_first_pts = {'value': int(start * Gst.SECOND) if start > 0.0001 else None}
        # Audit CUDA output against the ordered NVDEC frame sequence. JetPack
        # keeps the actual timestamp in NVMM metadata through nvivafilter and
        # NVENC; assigning a replacement Gst.Buffer.pts at the Scene pad does
        # not update that metadata and would make the EOS comparison mix two
        # clocks. Therefore this bridge validates frame coverage but leaves
        # the authoritative decoder PTS intact for the encoder and muxer.
        decoded_timing = deque()
        decoded_pts_deltas = []
        last_decoded_pts = None
        # Pair Scene and encoder buffers in streaming order.  PTS keys can
        # legally repeat, therefore every timestamp owns a FIFO bucket.
        # Encoder matching consumes one Scene frame at a time while preserving
        # streaming memory bounds.
        scene_encode_pending = {}
        scene_encode_pending_count = 0
        pts_pending_peak = 0
        encode_unmatched = 0
        decoded_clock = {'first': None, 'last': None, 'frames': 0, 'restored': 0, 'unmatched': 0}
        scene_clock = {'first': None, 'last': None, 'last_duration': None}
        scene_media_first_pts = {'value': None}
        scene_previous_pts = {'value': None}
        pts_tolerance_ns = max(2_000_000, int(Gst.SECOND / max(1.0, fps) * 0.25))
        pts_audit = {
            'sourceToSceneFrames': 0, 'sourceToSceneMismatches': 0, 'sourceToSceneMaxDeltaNs': 0,
            'sceneToEncodeFrames': 0, 'sceneToEncodeMismatches': 0, 'sceneToEncodeMaxDeltaNs': 0
        }
        source_encode_stats = {'frames': 0, 'mismatches': 0, 'maxDeltaNs': 0}
        source_encode_samples = []
        trace_pts = os.environ.get('BR2K_NATIVE_NVMM_TRACE_PTS') == '1'
        trace_encode_pairs = []
        lead_scene_frames = {'remaining': leading_video_frames}
        # The finite interval is inclusive of its first frame.  A duration of
        # two seconds at 59.48fps therefore needs 120 frames (PTS 0 through
        # the frame at roughly 2.0s), not only ceil(2*59.48)=119. Dropping at
        # the latter count shortens every chunk by one frame interval and
        # makes the final audio/video timeline drift progressively.
        requested_frame_count = max(1, int(math.ceil(duration * fps)) + 1)
        wall_started = GLib.get_monotonic_time()
        progress_report = {'last_wall_us': wall_started, 'last_media': -1.0}
        def emit_progress(buffer):
            """Stream PTS-derived progress; wall time is only a report cadence."""
            if buffer.pts == Gst.CLOCK_TIME_NONE or scene_media_first_pts['value'] is None:
                return
            wall_now = GLib.get_monotonic_time()
            buffer_duration = buffer.duration if buffer.duration != Gst.CLOCK_TIME_NONE and buffer.duration > 0 else None
            if buffer_duration is None and scene_previous_pts['value'] is not None:
                delta = int(buffer.pts) - int(scene_previous_pts['value'])
                buffer_duration = delta if delta > 0 else None
            if buffer_duration is None:
                buffer_duration = max(1, int(Gst.SECOND / max(1.0, fps)))
            media_end_pts = int(buffer.pts) + int(buffer_duration)
            media_seconds = max(0.0, min(duration, (media_end_pts - scene_first_pts['value']) / Gst.SECOND))
            # A fast Orin can finish a finite source range in a few seconds. Keep
            # the UI responsive without emitting one JSON line per frame.
            if media_seconds <= progress_report['last_media'] + 0.01 or wall_now - progress_report['last_wall_us'] < 250000:
                return
            elapsed = max(0.001, (wall_now - wall_started) / GLib.USEC_PER_SEC)
            payload = {
                'nativeNvmmProgress': {
                    'mediaSeconds': media_seconds,
                    'frames': counters['encode'],
                    'wallSeconds': elapsed,
                    'decode': counters['decode'] / elapsed,
                    'scene': counters['scene'] / elapsed,
                    'encode': counters['encode'] / elapsed,
                    'total': counters['encode'] / elapsed,
                    'pipelineFps': counters['encode'] / elapsed
                }
            }
            print(json.dumps(payload, ensure_ascii=False), flush=True)
            progress_report['last_wall_us'] = wall_now
            progress_report['last_media'] = media_seconds
        def count_buffer(_pad, info, key):
            nonlocal pts_pending_peak, encode_unmatched, last_decoded_pts, scene_encode_pending_count
            buffer = info.get_buffer()
            if not buffer:
                return Gst.PadProbeReturn.OK
            if key == 'decode' and not negotiated_fps['value']:
                # This probe executes before the buffer reaches nvivafilter.
                # The CUDA customer library reads this environment value on
                # its first callback, so it receives the negotiated rational
                # rate rather than the lossy decimal displayed by FFmpeg.
                caps = _pad.get_current_caps()
                caps_text = caps.to_string() if caps else ''
                source_rate, scene_rate = resolve_native_scene_fps(caps_text, scene_fps)
                if source_rate != 'unavailable':
                    negotiated_fps['value'] = source_rate
                    # Keep a numeric fallback for the raw-I420 compatibility
                    # path; native NVMM drawing uses the ordered PTS queue.
                    # The customer library consumes a numeric value:
                    # writing "60000/1001" previously made strtod() see
                    # 60000 fps, freezing all normal-time overlays near t=0.
                    # Preserve the source rational rate as a precise decimal
                    # for the renderer, while retaining the rational form in
                    # diagnostics.
                    os.environ['BR2K_CUDA_SCENE_FPS'] = format(scene_rate, '.12g')
                    native_nvmm_trace('negotiated source fps=' + negotiated_fps['value'] + ' (' + os.environ['BR2K_CUDA_SCENE_FPS'] + ')')
                elif caps_text:
                    # Avoid re-querying once per decoded frame on unusual
                    # streams whose negotiated caps omit framerate or use
                    # 0/1 for an unknown rate. Zero must never replace the
                    # request's valid rate: CUDA clamps it to 1 fps, consumes
                    # the entire overlay timeline in seconds, then emits
                    # an otherwise successful video without danmaku.
                    negotiated_fps['value'] = 'unavailable'
                    native_nvmm_trace('decoder caps have no positive framerate; retaining source/request fps=' + str(scene_fps) + ': ' + caps_text)
            if counters[key] == 0:
                native_nvmm_trace('first ' + key + ' buffer pts=' + str(buffer.pts))
            if key == 'decode' and buffer.pts != Gst.CLOCK_TIME_NONE:
                source_duration = buffer.duration if buffer.duration != Gst.CLOCK_TIME_NONE and buffer.duration > 0 else Gst.CLOCK_TIME_NONE
                decoded_timing.append((buffer.pts, source_duration))
                decoded_clock['frames'] += 1
                if decoded_clock['first'] is None:
                    decoded_clock['first'] = buffer.pts
                decoded_clock['last'] = buffer.pts
                if last_decoded_pts is not None and len(decoded_pts_deltas) < 64:
                    delta = int(buffer.pts) - int(last_decoded_pts)
                    if delta > 0:
                        decoded_pts_deltas.append(delta)
                last_decoded_pts = buffer.pts
            if key == 'scene' and buffer.pts == Gst.CLOCK_TIME_NONE and counters['scene'] >= requested_frame_count:
                # A timestamp-less buffer is not expected from NVDEC, but do
                # not leave an abnormal pipeline running forever.  This is
                # only a fallback; normal output always uses the PTS branch.
                if not eos_at_target['sent']:
                    eos_at_target['sent'] = True
                    native_nvmm_trace('send EOS at frame fallback=' + str(counters['scene']))
                    pipeline.send_event(Gst.Event.new_eos())
                return Gst.PadProbeReturn.DROP
            # EOS is sent from the streaming thread when the scene output
            # reaches the requested media PTS. It is deliberately not a
            # GLib timeout: a 4x realtime pipeline still emits exactly the
            # finite source range as a realtime one.
            if key == 'scene' and buffer.pts != Gst.CLOCK_TIME_NONE:
                source_pts_for_scene = None
                # `concat` emits physical black lead frames before it releases
                # the decoded branch. Do not consume decoder timing for these
                # frames even if NVDEC has already prefetched source surfaces.
                is_lead_scene_frame = lead_scene_frames['remaining'] > 0
                if is_lead_scene_frame:
                    lead_scene_frames['remaining'] -= 1
                elif decoded_timing:
                    source_pts, source_duration = decoded_timing.popleft()
                    source_pts_for_scene = int(source_pts)
                    delta = abs(int(buffer.pts) - int(source_pts))
                elif decoded_clock['frames'] > 0:
                    decoded_clock['unmatched'] += 1
                # Container tracks need not begin at PTS 0 (the HEVC fixture
                # begins at 66.7ms). Anchor the finite chunk at the first
                # output scene PTS, rather than an assumed absolute zero, so
                # every chunk contains its requested media duration.
                if scene_first_pts['value'] is None:
                    scene_first_pts['value'] = buffer.pts
                if not is_lead_scene_frame and scene_media_first_pts['value'] is None:
                    scene_media_first_pts['value'] = buffer.pts
                target_pts = scene_first_pts['value'] + int(duration * Gst.SECOND)
                # NVDEC can negotiate a stream rate that differs slightly
                # from the container average (for example a 60/1 PTS clock
                # with a 59.483fps average).  Once a real Scene PTS exists,
                # that timestamp is authoritative; a frame-count cutoff here
                # would terminate a finite range early. Keep the count
                # only as a defensive fallback for buffers without PTS.
                reached_pts_budget = buffer.pts >= target_pts
                if reached_pts_budget:
                    if not eos_at_target['sent']:
                        eos_at_target['sent'] = True
                        native_nvmm_trace('send EOS at scene pts=' + str(buffer.pts))
                        pipeline.send_event(Gst.Event.new_eos())
                    return Gst.PadProbeReturn.DROP
                scene_clock['first'] = scene_clock['first'] if scene_clock['first'] is not None else buffer.pts
                scene_clock['last'] = buffer.pts
                scene_clock['last_duration'] = buffer.duration if buffer.duration != Gst.CLOCK_TIME_NONE and buffer.duration > 0 else None
                emit_progress(buffer)
                scene_previous_pts['value'] = buffer.pts
                if source_pts_for_scene is not None:
                    decoded_clock['restored'] += 1
                    delta = abs(int(buffer.pts) - source_pts_for_scene)
                    pts_audit['sourceToSceneFrames'] += 1
                    pts_audit['sourceToSceneMaxDeltaNs'] = max(pts_audit['sourceToSceneMaxDeltaNs'], delta)
                    if delta > pts_tolerance_ns:
                        pts_audit['sourceToSceneMismatches'] += 1
                scene_pts = int(buffer.pts)
                bucket = scene_encode_pending.setdefault(scene_pts, deque())
                bucket.append(source_pts_for_scene)
                scene_encode_pending_count += 1
                pts_pending_peak = max(pts_pending_peak, scene_encode_pending_count)
            counters[key] += 1
            if key == 'encode' and buffer.pts != Gst.CLOCK_TIME_NONE:
                source_pts = None
                scene_pts = None
                encode_pts = int(buffer.pts)
                matched_scene_pts = None
                if encode_pts in scene_encode_pending:
                    matched_scene_pts = encode_pts
                elif scene_encode_pending:
                    nearest = min(scene_encode_pending, key=lambda value: abs(int(value) - encode_pts))
                    if abs(int(nearest) - encode_pts) <= pts_tolerance_ns:
                        matched_scene_pts = int(nearest)
                if matched_scene_pts is not None:
                    bucket = scene_encode_pending[matched_scene_pts]
                    source_pts = bucket.popleft()
                    scene_pts = matched_scene_pts
                    scene_encode_pending_count -= 1
                    if not bucket:
                        del scene_encode_pending[matched_scene_pts]
                if scene_pts is not None:
                    delta = abs(encode_pts - scene_pts)
                    pts_audit['sceneToEncodeFrames'] += 1
                    pts_audit['sceneToEncodeMaxDeltaNs'] = max(
                        pts_audit['sceneToEncodeMaxDeltaNs'], delta)
                    if delta > pts_tolerance_ns:
                        pts_audit['sceneToEncodeMismatches'] += 1
                        if trace_pts and len(trace_encode_pairs) < 8:
                            trace_encode_pairs.append({
                                'scenePts': scene_pts, 'encodePts': encode_pts,
                                'deltaNs': delta
                            })
                    if source_pts is not None:
                        source_delta = abs(encode_pts - source_pts)
                        source_encode_stats['frames'] += 1
                        source_encode_stats['maxDeltaNs'] = max(
                            source_encode_stats['maxDeltaNs'], source_delta)
                        if source_delta > pts_tolerance_ns:
                            source_encode_stats['mismatches'] += 1
                            if trace_pts and len(source_encode_samples) < 8:
                                source_encode_samples.append({
                                    'sourcePts': source_pts,
                                    'encodePts': encode_pts,
                                    'deltaNs': source_delta
                                })
                else:
                    encode_unmatched += 1
                if encoded_pts['first'] is None:
                    encoded_pts['first'] = buffer.pts
                end = buffer.pts
                if buffer.duration != Gst.CLOCK_TIME_NONE:
                    end += buffer.duration
                encoded_pts['end'] = max(encoded_pts['end'] or end, end)
            return Gst.PadProbeReturn.OK
        # A clean merge has no overlays. Keep frames in NVMM and use VIC for
        # scaling, without loading the CUDA/ASS renderer or queuing unused
        # drawing clocks. The same source→output PTS audit still applies.
        if has_scene_objects:
            clock_library = ctypes.CDLL(CUDA_SCENE_CUSTOMER_LIBRARY)
            clock_library.br2k_scene_enable_pts_clock.argtypes = []
            clock_library.br2k_scene_enable_pts_clock.restype = None
            clock_library.br2k_scene_push_frame_time.argtypes = [ctypes.c_double]
            clock_library.br2k_scene_push_frame_time.restype = ctypes.c_int
            clock_library.br2k_scene_enable_pts_clock()
        # Zero is a real clip origin too. Anchoring a whole-file export at
        # its first decoded picture erased a small edit-list lead, while a
        # mid-file preflight correctly retained its residual source PTS.
        drawing_clock = {'first': int(start * Gst.SECOND)}
        def supply_drawing_time(_pad, info):
            buffer = info.get_buffer()
            if not buffer:
                return Gst.PadProbeReturn.OK
            if buffer.pts == Gst.CLOCK_TIME_NONE:
                with open(timeline + '.error', 'w', encoding='utf-8') as marker:
                    marker.write('CUDA Scene 输入帧没有有效 PTS，拒绝按帧数猜测弹幕时间。')
                return Gst.PadProbeReturn.DROP
            if drawing_clock['first'] is None:
                drawing_clock['first'] = int(buffer.pts)
            seconds = (int(buffer.pts) - drawing_clock['first']) / Gst.SECOND
            if not clock_library.br2k_scene_push_frame_time(seconds):
                return Gst.PadProbeReturn.DROP
            return Gst.PadProbeReturn.OK
        if has_scene_objects:
            composite.get_static_pad('sink').add_probe(Gst.PadProbeType.BUFFER, supply_drawing_time)
        for name, element in [('decode', decoder), ('scene', composite), ('encode', encode)]:
            element.get_static_pad('src').add_probe(Gst.PadProbeType.BUFFER, count_buffer, name)
        output_digest = hashlib.sha256()
        output_bytes = {'count': 0}
        def audit_output(_pad, info):
            if info.type & Gst.PadProbeType.BUFFER:
                buffer = info.get_buffer()
                data = buffer.extract_dup(0, buffer.get_size())
                output_digest.update(data)
                output_bytes['count'] += len(data)
            return Gst.PadProbeReturn.OK
        pipeline.get_by_name('output').get_static_pad('sink').add_probe(Gst.PadProbeType.BUFFER, audit_output)
        bus = pipeline.get_bus()
        cache_stats = {}
        try:
            if pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
                fail('无法启动原生 NVMM 管线。')
            native_nvmm_trace('pipeline PLAYING')
            # A wall-clock timer cuts a fast NVMM pipeline short.  JetPack's
            # nvivafilter does not accept a pipeline-wide stop segment on every
            # release, so seek the media start and use the CUDA Scene output PTS
            # to inject EOS at the requested end instead.
            if needs_segment_seek:
                deadline = GLib.get_monotonic_time() + 5 * GLib.USEC_PER_SEC
                while not startup_gate['reached'] and GLib.get_monotonic_time() < deadline:
                    message = pipeline.get_bus().timed_pop_filtered(10 * Gst.MSECOND, Gst.MessageType.ERROR)
                    if message:
                        error, debug = message.parse_error()
                        fail('原生 NVMM 分段定位预热失败：' + str(error) + ('；' + str(debug) if debug else ''))
                if not startup_gate['reached']:
                    fail('原生 NVMM 分段定位预热超时。')
                # nvivafilter is a transform, not a seekable demuxer. Seeking the
                # whole pipeline therefore returns false on JetPack even though
                # qtdemux can seek the MP4 perfectly well. Target qtdemux itself
                # and carry both segment bounds in the media clock; EOS below is
                # only a defensive stop, never a wall-clock timer.
                demux = pipeline.get_by_name('demux')
                seek_target = demux if demux else pipeline
                segment_stop = int((start + duration) * Gst.SECOND)
                startup_gate['seeking'] = True
                seek_event = Gst.Event.new_seek(
                    1.0,
                    Gst.Format.TIME,
                    Gst.SeekFlags.FLUSH | Gst.SeekFlags.KEY_UNIT | Gst.SeekFlags.ACCURATE,
                    Gst.SeekType.SET,
                    int((start - seek_preroll_sec) * Gst.SECOND),
                    Gst.SeekType.SET,
                    segment_stop
                )
                startup_gate['seek_seqnum'] = seek_event.get_seqnum()
                seek_ok = seek_target.send_event(seek_event)
                if not seek_ok:
                    fail('原生 NVMM qtdemux 无法定位到分段起点。')
            native_nvmm_trace('waiting for EOS')
            while True:
                # Only the tiny bundled admission samples have a no-progress
                # deadline. Production chunks are terminated by Scene PTS,
                # never by wall clock, so a heavily loaded yet valid export is
                # not cut short.
                wait_time = 250 * Gst.MSECOND
                message = bus.timed_pop_filtered(wait_time, Gst.MessageType.ERROR | Gst.MessageType.EOS)
                failure_marker = timeline + '.error'
                if os.path.isfile(failure_marker):
                    with open(failure_marker, encoding='utf-8') as failure_file:
                        fail('CUDA Scene 合成失败：' + failure_file.read(4096))
                if message is None:
                    if request.get('selfTest') and GLib.get_monotonic_time() - wall_started > 6 * GLib.USEC_PER_SEC:
                        fail('原生 NVMM 自检在 6 秒内未完成媒体 EOS。')
                    continue
                if message.type == Gst.MessageType.EOS: break
                error, debug = message.parse_error(); fail('原生 NVMM：' + str(error) + ('；' + str(debug) if debug else ''))
            try:
                if not has_scene_objects:
                    raise OSError('No Scene textures in a clean merge')
                cache_library = ctypes.CDLL(CUDA_SCENE_CUSTOMER_LIBRARY)
                cache_library.br2k_scene_cache_peak_bytes.restype = ctypes.c_ulonglong
                cache_library.br2k_scene_texture_upload_count.restype = ctypes.c_ulonglong
                cache_stats = {'peakBytes': cache_library.br2k_scene_cache_peak_bytes(),
                               'uploads': cache_library.br2k_scene_texture_upload_count(), 'limitBytes': 512 * 1024 ** 2}
            except (OSError, AttributeError):
                pass
        finally:
            pipeline.set_state(Gst.State.NULL)
        if output_container == 'mkv':
            verify_native_output_storage(output['path'], output_bytes['count'], output_digest.digest(),
                lambda metrics: print(json.dumps({'nativeNvmmFinalizing': metrics}, ensure_ascii=False), flush=True))
        wall_seconds = max(0.001, (GLib.get_monotonic_time() - wall_started) / GLib.USEC_PER_SEC)
        measured_media_seconds = 0.0
        media_clock = 'frame-fallback'
        pending_remaining = scene_encode_pending_count
        pending_source_remaining = sum(
            1
            for bucket in scene_encode_pending.values()
            for source_pts in bucket
            if source_pts is not None
        )
        # Any Scene frame still waiting at EOS or encoder frame without a
        # Scene counterpart is a concrete coverage failure, not a reason to
        # retain the whole PTS history.
        pts_audit['sceneToEncodeMismatches'] += pending_remaining + encode_unmatched
        source_encode_stats['mismatches'] += pending_source_remaining + encode_unmatched
        source_encode_frames = source_encode_stats['frames']
        source_encode_mismatches = source_encode_stats['mismatches']
        source_encode_max_delta_ns = source_encode_stats['maxDeltaNs']
        observed_frame_ns = int(statistics.median(decoded_pts_deltas)) if decoded_pts_deltas else max(1, int(Gst.SECOND / max(1.0, fps)))
        if encoded_pts['first'] is not None and encoded_pts['end'] is not None:
            measured_media_seconds = max(0.0, (encoded_pts['end'] - encoded_pts['first']) / Gst.SECOND)
            media_clock = 'encode-pts'
        # Some JetPack parser/encoder combinations do not retain a duration on
        # the final access unit.  Frame count at the negotiated rational fps
        # is still media time, never wall time.
        if leading_video_frames or measured_media_seconds <= 0:
            if scene_clock['first'] is not None and scene_clock['last'] is not None:
                scene_end_pts = int(scene_clock['last']) + int(scene_clock['last_duration'] or observed_frame_ns)
                measured_media_seconds = max(0.0, (scene_end_pts - int(scene_clock['first'])) / Gst.SECOND)
                media_clock = 'scene-pts'
            else:
                measured_media_seconds = min(duration, counters['encode'] / max(1.0, fps))
                media_clock = 'frame-fallback'
        total = counters['encode'] / wall_seconds
        expected_restored = max(0, min(decoded_clock['frames'], counters['scene'] - leading_video_frames))
        # Packet-duration coverage alone can look valid when the source video
        # starts after audio: 1.019 seconds of absent decoded frames still
        # leaves a file that ends close to the requested stop time.  Require
        # the finite media interval in frames too, otherwise the first chunk
        # would silently omit its black lead and make audio lead video.
        minimum_frames = max(1, int(math.ceil(duration * fps)) - 2)
        coverage_tolerance_ns = max(observed_frame_ns * 3, 50_000_000)
        requested_duration_ns = int(max(0.0, duration) * Gst.SECOND)
        scene_end = None
        if scene_clock['last'] is not None:
            scene_end = int(scene_clock['last']) + int(scene_clock['last_duration'] or observed_frame_ns)
        encode_end = int(encoded_pts['end']) if encoded_pts['end'] is not None else None
        scene_coverage_ns = max(0, int(scene_end - scene_clock['first'])) if scene_end is not None and scene_clock['first'] is not None else 0
        encode_coverage_ns = max(0, int(encode_end - encoded_pts['first'])) if encode_end is not None and encoded_pts['first'] is not None else 0
        scene_coverage_ok = scene_coverage_ns + coverage_tolerance_ns >= requested_duration_ns
        encode_coverage_ok = encode_coverage_ns + coverage_tolerance_ns >= requested_duration_ns
        source_scene_ok = (
            pts_audit['sourceToSceneMismatches'] == 0 and
            pts_audit['sourceToSceneFrames'] >= max(0, expected_restored - 2)
        )
        scene_encode_ok = (
            pts_audit['sceneToEncodeMismatches'] == 0 and
            pts_audit['sceneToEncodeFrames'] >= max(0, counters['scene'] - 2)
        )
        source_encode_ok = (
            source_encode_mismatches == 0 and
            source_encode_frames >= max(0, expected_restored - 2)
        )
        timing_ok = (
            decoded_clock['unmatched'] == 0 and
            decoded_clock['restored'] >= max(0, expected_restored - 2) and
            scene_coverage_ok and encode_coverage_ok and source_scene_ok and scene_encode_ok and source_encode_ok and
            pending_remaining == 0 and encode_unmatched == 0
        )
        if output_container == 'mkv' and not timing_ok:
            if trace_pts and trace_encode_pairs:
                native_nvmm_trace('scene→encode samples=' + json.dumps(trace_encode_pairs, ensure_ascii=False))
            if trace_pts and source_encode_samples:
                native_nvmm_trace('source→encode samples=' + json.dumps(source_encode_samples, ensure_ascii=False))
            fail('NVMM CUDA Scene PTS 映射未覆盖完整媒体时间：解码=%d，source→Scene=%d/%d（偏差=%d），Scene→编码=%d/%d（偏差=%d），source→编码=%d/%d（偏差=%d），未匹配=%d，编码=%d/%d；Scene/编码覆盖=%.3f/%.3fs，请求=%.3fs。' % (
                decoded_clock['frames'], pts_audit['sourceToSceneFrames'], expected_restored,
                pts_audit['sourceToSceneMismatches'], pts_audit['sceneToEncodeFrames'], counters['scene'],
                pts_audit['sceneToEncodeMismatches'], source_encode_frames, counters['encode'],
                source_encode_mismatches, decoded_clock['unmatched'], counters['encode'], minimum_frames,
                scene_coverage_ns / Gst.SECOND, encode_coverage_ns / Gst.SECOND, duration))
        return {
            'frames': counters['encode'], 'mediaSeconds': measured_media_seconds, 'mediaClock': media_clock, 'wallSeconds': wall_seconds,
            'drawingClock': 'input-pts-fifo' if has_scene_objects else 'none',
            'seekPrerollSec': seek_preroll_sec,
            'textures': timeline_request.get('_textureStats'),
            'textureCache': cache_stats,
            'outputStorageVerified': output_container == 'mkv',
            'decode': counters['decode'] / wall_seconds, 'scene': counters['scene'] / wall_seconds,
            'encode': total, 'total': total, 'pipelineFps': total,
            'ptsBridge': {
                'ok': timing_ok, 'decodedFrames': decoded_clock['frames'], 'restoredFrames': decoded_clock['restored'],
                'unmatchedSceneFrames': decoded_clock['unmatched'], 'leadingFrames': leading_video_frames,
                'encodedFrames': counters['encode'], 'minimumFrames': minimum_frames,
                'sourceFirstPts': decoded_clock['first'], 'sourceLastPts': decoded_clock['last'],
                'sourceToSceneFrames': pts_audit['sourceToSceneFrames'],
                'sourceToSceneMismatches': pts_audit['sourceToSceneMismatches'],
                'sourceToSceneMaxDeltaSec': pts_audit['sourceToSceneMaxDeltaNs'] / Gst.SECOND,
                'sceneToEncodeFrames': pts_audit['sceneToEncodeFrames'],
                'sceneToEncodeMismatches': pts_audit['sceneToEncodeMismatches'],
                'sceneToEncodeMaxDeltaSec': pts_audit['sceneToEncodeMaxDeltaNs'] / Gst.SECOND,
                'sourceToEncodeFrames': source_encode_frames,
                'sourceToEncodeMismatches': source_encode_mismatches,
                'sourceToEncodeMaxDeltaSec': source_encode_max_delta_ns / Gst.SECOND,
                'pendingPeak': pts_pending_peak,
                'pendingRemaining': pending_remaining,
                'unmatchedEncodeFrames': encode_unmatched,
                'sceneCoverageSec': scene_coverage_ns / Gst.SECOND,
                'encodeCoverageSec': encode_coverage_ns / Gst.SECOND,
                'requestedDurationSec': requested_duration_ns / Gst.SECOND,
                'coverageToleranceSec': coverage_tolerance_ns / Gst.SECOND,
                'observedFrameDurationSec': observed_frame_ns / Gst.SECOND,
                'diagnosticMinimumFrames': minimum_frames
            }
        }
    finally:
        if pipeline:
            pipeline.set_state(Gst.State.NULL)
            pipeline.get_state(5 * Gst.SECOND)
            pipeline = None
        shutil.rmtree(work_dir, ignore_errors=True)


def probe():
    Gst.init(None)
    cuda_available = [name for name in CUDA_NVMM_REQUIRED_ELEMENTS if Gst.ElementFactory.find(name)]
    cuda_ready = len(cuda_available) == len(CUDA_NVMM_REQUIRED_ELEMENTS) and os.path.isfile(CUDA_SCENE_CUSTOMER_LIBRARY)
    available = cuda_available if cuda_ready else [name for name in REQUIRED_ELEMENTS if Gst.ElementFactory.find(name)]
    payload = {
        'protocol': PROTOCOL,
        'backend': 'cuda-gstreamer' if cuda_ready else 'gl-gstreamer',
        'version': '0.1.0',
        'capabilities': CAPABILITIES,
        'gstreamerElements': available,
        'nativeNvmmScene': bool(cuda_ready and Gst.ElementFactory.find('nvv4l2decoder'))
    }
    print(json.dumps(payload, ensure_ascii=False))
    return 0 if cuda_ready or len(available) == len(REQUIRED_ELEMENTS) else 3


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--probe')
    parser.add_argument('--request')
    parser.add_argument('--native-scene-request')
    parser.add_argument('--native-nvmm-self-test', action='store_true')
    parser.add_argument('--decode-native', action='store_true')
    parser.add_argument('--input')
    parser.add_argument('--codec')
    parser.add_argument('--width', type=int)
    parser.add_argument('--height', type=int)
    parser.add_argument('--fps')
    parser.add_argument('--start')
    parser.add_argument('--duration')
    parser.add_argument('--converter')
    parser.add_argument('--output-fd')
    parser.add_argument('--self-test', action='store_true')
    args = parser.parse_args()
    Gst.init(None)
    if args.probe == 'json': return probe()
    if args.decode_native:
        decode_native(args)
        return 0
    if args.native_scene_request:
        with open(args.native_scene_request, 'r', encoding='utf-8') as handle:
            metrics = render_native_nvmm(json.load(handle))
        print(json.dumps({'nativeNvmmMetrics': metrics}, ensure_ascii=False))
        return 0
    if args.native_nvmm_self_test:
        reports, failures = {}, {}
        for source_codec, source_name in [('h264', 'h264-sample.mp4'), ('hevc', 'hevc-sample.mp4')]:
            source = '/usr/lib/bili-record-2k/assets/jetson-self-test/' + source_name
            # Never reuse a predictable /tmp filename: the service runs as
            # bili-record-2k while a manual probe may have left a why-owned
            # file behind, and /tmp's sticky bit correctly prevents us from
            # overwriting it.  A unique path also keeps concurrent probes
            # independent; remove the placeholder before GStreamer opens it.
            target_fd, target = tempfile.mkstemp(prefix='br2k-native-nvmm-self-test-', suffix='-' + source_codec + '.h265')
            os.close(target_fd)
            try: os.unlink(target)
            except FileNotFoundError: pass
            request = {
                'protocol': PROTOCOL, 'backend': 'cuda-gstreamer', 'selfTest': True,
                'input': {'path': source, 'codec': source_codec, 'startTime': 0, 'duration': 2},
                # The bundled samples are 30/1. Keep this matching their
                # native rational rate: nvvidconv preserves timing but is not
                # a framerate converter, so asking it for 30000/1001 would
                # test an impossible caps conversion rather than NVMM.
                'output': {'path': target, 'codec': 'hevc_nvv4l2', 'width': 320, 'height': 180, 'fps': 30, 'bitrate': 1000000},
                'scene': {'objects': [{'id': 'native-self-test-card-' + source_codec, 'type': 'Card', 'start': 0, 'end': 2,
                    'frame': {'x': 18, 'y': 18, 'width': 180, 'height': 72}, 'zIndex': 1,
                    'style': {'fill': '#3d70dd', 'opacity': 1, 'cornerRadius': 16}, 'props': {}}]}
            }
            try:
                metrics = render_native_nvmm(request)
                if not os.path.isfile(target) or os.path.getsize(target) < 1024:
                    fail('没有生成有效 H.265。')
                reports[source_codec] = metrics
            except Exception as error:
                # H.264 and HEVC are independent admission checks. Never hide
                # the second result merely because the first decoder path
                # failed; production still requires both to succeed.
                failures[source_codec] = str(error)
            finally:
                try: os.unlink(target)
                except FileNotFoundError: pass
        payload = {'ok': not failures, 'nativeNvmmMetrics': reports}
        if failures: payload['nativeNvmmFailures'] = failures
        print(json.dumps(payload, ensure_ascii=False))
        return 0 if not failures else 3
    if args.self_test:
        target_fd, target = tempfile.mkstemp(prefix='br2k-gpu-scene-self-test-', suffix='.h264')
        os.close(target_fd)
        try: os.unlink(target)
        except FileNotFoundError: pass
        request = {
            'protocol': PROTOCOL, 'backend': 'cuda-gstreamer',
            'output': {'path': target, 'codec': 'h264_nvv4l2', 'width': 320, 'height': 180, 'fps': 30, 'bitrate': 1000000},
            'input': {'duration': 2}, 'scene': {'objects': [{
                'id': 'self-test-card', 'type': 'Card', 'start': 0, 'end': 2,
                'frame': {'x': 18, 'y': 18, 'width': 180, 'height': 72}, 'zIndex': 1,
                'style': {'fill': '#3d70dd', 'opacity': 1, 'cornerRadius': 16}, 'props': {},
                'animations': [{'type': 'Move', 'start': 0, 'end': 1, 'from': {'x': 18, 'y': 18}, 'to': {'x': 100, 'y': 18}}]
            }]}
        }
        try:
            render(request, io.BytesIO(bytes(320 * 180 * 3 // 2 * 60)))
            if not os.path.isfile(target) or os.path.getsize(target) < 1024: fail('GPU Scene 自检没有生成有效 H.264。')
            print(json.dumps({'ok': True, 'output': target}, ensure_ascii=False))
            return 0
        finally:
            try: os.unlink(target)
            except FileNotFoundError: pass
    if not args.request: fail('需要 --request <scene-request.json>。')
    with open(args.request, 'r', encoding='utf-8') as handle: render(json.load(handle))
    return 0


if __name__ == '__main__':
    try:
        exit_code = main()
    except Exception as error:
        print('GPU Scene renderer failed: ' + str(error), file=sys.stderr)
        exit_code = 1
    # Release GI callback cycles and stop GStreamer's task pool before Python
    # unloads NVIDIA libraries. Otherwise a VIC task can still execute code
    # inside libnvvic after libnvbufsurftransform's exit handler dlcloses it.
    gc.collect()
    Gst.deinit()
    sys.exit(exit_code)
