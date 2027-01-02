#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
office_text.py — 文档读取（统一入口）与 Word 写入（Markdown → 真 OOXML）。纯标准库，零依赖。

由内置工具 file_read / docx_read / docx_write 调用，JSON 走 stdin，JSON 走 stdout：

    {"mode": "read", "path": "...", "options": {"sheet": "Sheet2"|"2", "entry": "README.txt", "maxRows": 200, "maxCols": 64,
                                                 "startRow": 1, "pages": "1-5", "password": "..."}}
        → {"ok": true, "kind": "docx|xlsx|pptx|zip|pdf|image|ole|text|binary", "markdown": "...",
           "meta": {...}, "extras": [...], "notes": [...]}
    {"mode": "write", "path": "...", "content": "<Markdown>", "workspaceDir": "..."}
        → {"ok": true, "paragraphs": N, "tables": N, "images": N, "empty": N}
    {"mode": "write_xlsx", "path": "...", "content": "<Markdown 表格或 JSON>"}
        → {"ok": true, "sheets": N, "rows": N, "cells": N, "names": [...]}
    {"mode": "write_csv", "path": "...", "content": "<Markdown 表格或 JSON>"}
        → {"ok": true, "rows": N, "cells": N, "bom": true, "lineEnding": "CRLF"}（给 Excel / WPS 用户：UTF-8 带 BOM、CRLF、RFC 4180 转义）
    {"mode": "read_pdf_bytes", "data_b64": "<PDF 文件的 base64>", "options": {"pages": "..."}}
        → 同 read 的 pdf 结果（网页上抓到的 PDF 不落盘，在内存里提取）

读取按扩展名加文件魔数分派：
    docx  标题 / 段落 / 列表 / 表格 / 加粗斜体 → Markdown；页眉页脚、脚注、批注、图片、修订进 meta
    xlsx  每个 sheet 一张 Markdown 表：合并单元格、公式与当前值、日期、隐藏 sheet 进 meta；行数 / 列数 / 起始行可指定
    pptx  每页一节：标题、正文、表格、备注
    zip   列目录；按 entry 读一个文本成员
    pdf   文字层按页提取（可选依赖：本机有 PyMuPDF 或 pypdf 就用，都没有就如实说明并给安装提示）；
          加密的要密码，扫描件没有文字层（如实说明），默认每次 50 页
    text  编码识别：BOM → UTF-8 → GB18030 / Big5（按中文字符占比挑）
    ole   老版 .doc / .xls / .ppt：本机有能无头转换的办公软件（路径由 CORAL_SOFFICE_PATH 给）就转成新格式再读，没有就如实说
写入：Markdown 的常用子集 → 带 styles / numbering / footer 的 .docx（图片从工作区读）；
      Markdown 表格或 JSON → .xlsx（表头样式、冻结首行、筛选、数字 / 日期 / 百分比 / 布尔 / 公式按类型写）。
"""
import base64
import html as html_mod
import io
import json
import os
import re
import struct
import sys
import zipfile
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta
from pathlib import Path

# 随仓库带的纯 Python 小库（出处、版本、许可见 skills/_lib/vendor/README.md）：放到搜索路径最前面，
# 别人拉下仓库就能读 PDF 和老版 Excel，不用另外 pip install
VENDOR_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'vendor')
if os.path.isdir(VENDOR_DIR):
    sys.path.insert(0, VENDOR_DIR)

W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
S_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'
P_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main'
R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
PKG_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
PKG_REL_OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
CT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types'
WP_NS = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'
REL_OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/'


def w(tag):
    return '{%s}%s' % (W_NS, tag)


def sx(tag):
    return '{%s}%s' % (S_NS, tag)


def ax(tag):
    return '{%s}%s' % (A_NS, tag)


def px(tag):
    return '{%s}%s' % (P_NS, tag)


def rx(tag):
    return '{%s}%s' % (R_NS, tag)


def esc(s):
    return (str(s).replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;').replace('"', '&quot;'))


# ─── 编码识别 ─────────────────────────────────────────────────────────────

def _cjk_ratio(text):
    non_ascii = [c for c in text if ord(c) > 127]
    if not non_ascii:
        return 1.0
    cjk = sum(1 for c in non_ascii if '\u3000' <= c <= '\u9fff' or '\uff00' <= c <= '\uffef')
    return cjk / len(non_ascii)


def decode_bytes(data):
    """返回 (text, encoding, bad)。bad = 无法解码的字节个数（只在做不出更好选择时 > 0）。"""
    if data.startswith(b'\xff\xfe\x00\x00') or data.startswith(b'\x00\x00\xfe\xff'):
        try:
            return data.decode('utf-32'), 'utf-32 (BOM)', 0
        except UnicodeDecodeError:
            pass
    if data.startswith(b'\xef\xbb\xbf'):
        try:
            return data.decode('utf-8-sig'), 'utf-8 (BOM)', 0
        except UnicodeDecodeError:
            pass
    if data.startswith(b'\xff\xfe') or data.startswith(b'\xfe\xff'):
        try:
            return data.decode('utf-16'), 'utf-16 (BOM)', 0
        except UnicodeDecodeError:
            pass
    try:
        return data.decode('utf-8'), 'utf-8', 0
    except UnicodeDecodeError:
        pass
    best = None
    for enc in ('gb18030', 'big5'):
        try:
            text = data.decode(enc)
        except UnicodeDecodeError:
            continue
        ratio = _cjk_ratio(text)
        if best is None or ratio > best[2]:
            best = (text, enc, ratio)
        if ratio >= 0.5:
            break
    if best and best[2] >= 0.3:
        return best[0], best[1], 0
    text = data.decode('utf-8', 'replace')
    return text, 'utf-8', text.count('\ufffd')


# ─── 类型识别 ─────────────────────────────────────────────────────────────

ZIP_KIND_BY_PREFIX = (('word/', 'docx'), ('xl/', 'xlsx'), ('ppt/', 'pptx'))
IMAGE_EXTS = {'.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp'}


def sniff_kind(path, head):
    """按魔数分派。文本类返回 'text'；识别不出的二进制返回 'binary'。扩展名是 .docx 之类的文本文件也按文本读，由调用方提示。"""
    if head[:4] == b'PK\x03\x04':
        try:
            with zipfile.ZipFile(path) as z:
                names = z.namelist()[:200]
        except (zipfile.BadZipFile, OSError):
            return 'binary'
        for prefix, kind in ZIP_KIND_BY_PREFIX:
            if any(n.startswith(prefix) for n in names):
                return kind
        return 'zip'
    if head[:4] == b'%PDF':
        return 'pdf'
    if head[:4] == b'\xd0\xcf\x11\xe0':
        return 'ole'
    if head[:8] == b'\x89PNG\r\n\x1a\n' or head[:3] == b'\xff\xd8\xff' or head[:6] in (b'GIF87a', b'GIF89a') \
            or head[:2] == b'BM':
        return 'image'
    if head[:4] == b'RIFF':
        return 'image' if head[8:12] == b'WEBP' else 'binary'
    if head[:4] in (b'\xff\xfe\x00\x00', b'\x00\x00\xfe\xff') or head[:2] in (b'\xff\xfe', b'\xfe\xff'):
        return 'text'  # UTF-32 / UTF-16 带字节序标记：ASCII 字符后面跟 NUL，不能按 NUL 判成二进制
    if b'\x00' in head:
        return 'binary'
    return 'text'


# ─── 通用小件 ─────────────────────────────────────────────────────────────

def image_dims(data):
    try:
        if data[:8] == b'\x89PNG\r\n\x1a\n':
            width, height = struct.unpack('>II', data[16:24])
            return width, height
        if data[:6] in (b'GIF87a', b'GIF89a'):
            width, height = struct.unpack('<HH', data[6:10])
            return width, height
        if data[:2] == b'BM':
            width, height = struct.unpack('<ii', data[18:26])
            return abs(width), abs(height)
        if data[:2] == b'\xff\xd8':
            i = 2
            while i + 9 < len(data):
                if data[i] != 0xFF:
                    i += 1
                    continue
                marker = data[i + 1]
                if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
                    i += 2
                    continue
                seg_len = struct.unpack('>H', data[i + 2:i + 4])[0]
                if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                    height, width = struct.unpack('>HH', data[i + 5:i + 9])
                    return width, height
                i += 2 + seg_len
    except Exception:
        pass
    return None, None


def md_cell(text):
    return str(text).replace('|', '\\|').replace('\n', '<br>')


def md_table(rows):
    width = max((len(r) for r in rows), default=0)
    if not rows or width == 0:
        return ''
    rows = [list(r) + [''] * (width - len(r)) for r in rows]
    out = ['| ' + ' | '.join(md_cell(c) for c in rows[0]) + ' |', '| ' + ' | '.join('---' for _ in range(width)) + ' |']
    for r in rows[1:]:
        out.append('| ' + ' | '.join(md_cell(c) for c in r) + ' |')
    return '\n'.join(out)


def zip_text(z, name, cap=4 * 1024 * 1024):
    info = z.getinfo(name)
    if info.file_size > cap:
        with z.open(name) as f:
            data = f.read(cap)
        return data, True
    return z.read(name), False


# ─── docx 读取 ───────────────────────────────────────────────────────────

def _parse_docx_styles(z):
    styles = {}
    if 'word/styles.xml' not in z.namelist():
        return styles
    try:
        root = ET.fromstring(zip_text(z, 'word/styles.xml')[0])
    except ET.ParseError:
        return styles
    for st in root.findall(w('style')):
        sid = st.get(w('styleId'))
        name_el = st.find(w('name'))
        based_el = st.find(w('basedOn'))
        outline = num_id = ilvl = None
        ppr = st.find(w('pPr'))
        if ppr is not None:
            ol = ppr.find(w('outlineLvl'))
            if ol is not None:
                try:
                    outline = int(ol.get(w('val')))
                except ValueError:
                    outline = None
            numpr = ppr.find(w('numPr'))
            if numpr is not None:
                ni = numpr.find(w('numId'))
                num_id = ni.get(w('val')) if ni is not None else None
                il = numpr.find(w('ilvl'))
                try:
                    ilvl = int(il.get(w('val'))) if il is not None else 0
                except ValueError:
                    ilvl = 0
        styles[sid] = {
            'name': (name_el.get(w('val')) if name_el is not None else ''),
            'basedOn': based_el.get(w('val')) if based_el is not None else None,
            'outline': outline, 'numId': num_id, 'ilvl': ilvl,
        }
    return styles


def _style_chain(styles, sid):
    seen = set()
    while sid and sid in styles and sid not in seen:
        seen.add(sid)
        yield styles[sid]
        sid = styles[sid]['basedOn']


def _heading_level(styles, sid, ppr):
    for st in _style_chain(styles, sid):
        m = re.search(r'(?:heading|标题)\s*(\d)', st['name'], re.I)
        if m:
            return int(m.group(1))
    name = styles.get(sid, {}).get('name', '').strip().lower()
    if name == 'title':
        return 1
    if name == 'subtitle':
        return 2
    if ppr is not None and ppr.find(w('outlineLvl')) is not None:
        try:
            return int(ppr.find(w('outlineLvl')).get(w('val'))) + 1
        except ValueError:
            pass
    for st in _style_chain(styles, sid):
        if st['outline'] is not None and 0 <= st['outline'] <= 8:
            return st['outline'] + 1
    return 0


def _parse_numbering(z):
    nums, abstract = {}, {}
    if 'word/numbering.xml' not in z.namelist():
        return nums, abstract
    try:
        root = ET.fromstring(zip_text(z, 'word/numbering.xml')[0])
    except ET.ParseError:
        return nums, abstract
    for an in root.findall(w('abstractNum')):
        levels = {}
        for lvl in an.findall(w('lvl')):
            try:
                il = int(lvl.get(w('ilvl')))
            except (TypeError, ValueError):
                continue
            fmt = lvl.find(w('numFmt'))
            txt = lvl.find(w('lvlText'))
            start = lvl.find(w('start'))
            levels[il] = {
                'fmt': fmt.get(w('val')) if fmt is not None else 'decimal',
                'text': txt.get(w('val')) if txt is not None else '',
                'start': int(start.get(w('val'))) if start is not None and start.get(w('val')).isdigit() else 1,
            }
        abstract[an.get(w('abstractNumId'))] = levels
    for n in root.findall(w('num')):
        an_el = n.find(w('abstractNumId'))
        overrides = {}
        for ov in n.findall(w('lvlOverride')):
            so = ov.find(w('startOverride'))
            if so is not None and ov.get(w('ilvl')) is not None and (so.get(w('val')) or '').isdigit():
                overrides[int(ov.get(w('ilvl')))] = int(so.get(w('val')))
        nums[n.get(w('numId'))] = {
            'abstract': an_el.get(w('val')) if an_el is not None else None,
            'overrides': overrides,  # 列表实例可以改起始号（"从第三项开始数"）
        }
    return nums, abstract


def _list_info(ppr, sid, styles):
    num_id = ilvl = None
    if ppr is not None and ppr.find(w('numPr')) is not None:
        numpr = ppr.find(w('numPr'))
        ni = numpr.find(w('numId'))
        num_id = ni.get(w('val')) if ni is not None else None
        il = numpr.find(w('ilvl'))
        try:
            ilvl = int(il.get(w('val'))) if il is not None else 0
        except ValueError:
            ilvl = 0
    if num_id is None:
        for st in _style_chain(styles, sid):
            if st['numId'] is not None:
                num_id = st['numId']
                ilvl = ilvl if ilvl is not None else (st['ilvl'] or 0)
                break
    if num_id in (None, '0'):
        return None, None
    return num_id, (ilvl or 0)


def _number_text(value, fmt):
    if fmt == 'lowerLetter':
        s = ''
        while value > 0:
            value, rem = divmod(value - 1, 26)
            s = chr(97 + rem) + s
        return s
    if fmt == 'upperLetter':
        return _number_text(value, 'lowerLetter').upper()
    if fmt in ('lowerRoman', 'upperRoman'):
        vals = [(1000, 'm'), (900, 'cm'), (500, 'd'), (400, 'cd'), (100, 'c'), (90, 'xc'), (50, 'l'), (40, 'xl'),
                (10, 'x'), (9, 'ix'), (5, 'v'), (4, 'iv'), (1, 'i')]
        s = ''
        for v, sym in vals:
            while value >= v:
                s += sym
                value -= v
        return s.upper() if fmt == 'upperRoman' else s
    if fmt in ('chineseCounting', 'chineseCountingThousand', 'ideographDigital', 'ideographCounting',
               'japaneseCounting', 'taiwaneseCounting'):
        digits = '零一二三四五六七八九'
        if value < 10:
            return digits[value]
        if value < 20:
            return '十' + (digits[value - 10] if value > 10 else '')
        if value < 100:
            return digits[value // 10] + '十' + (digits[value % 10] if value % 10 else '')
        return str(value)
    return str(value)


class _DocxReader:
    def __init__(self, z):
        self.z = z
        self.styles = _parse_docx_styles(z)
        self.nums, self.abstract = _parse_numbering(z)
        self.counters = {}
        self.images = []
        self.tables = 0
        self.merged_cells = 0
        self.revisions = {'ins': 0, 'del': 0}
        self.rels = {}
        if 'word/_rels/document.xml.rels' in z.namelist():
            try:
                for rel in ET.fromstring(zip_text(z, 'word/_rels/document.xml.rels')[0]):
                    self.rels[rel.get('Id')] = {'target': rel.get('Target') or '', 'mode': rel.get('TargetMode') or ''}
            except ET.ParseError:
                pass
        self.images = []
        self.revisions = {'ins': 0, 'del': 0}

    # 行内片段 → [(text, bold, italic)]
    def run_segments(self, run):
        rpr = run.find(w('rPr'))
        bold = italic = False
        if rpr is not None:
            b = rpr.find(w('b'))
            bold = b is not None and (b.get(w('val')) or 'true') not in ('0', 'false', 'off')
            i = rpr.find(w('i'))
            italic = i is not None and (i.get(w('val')) or 'true') not in ('0', 'false', 'off')
        segs = []
        for ch in run:
            tag = ch.tag
            if tag == w('t'):
                segs.append((ch.text or '', bold, italic))
            elif tag == w('tab'):
                segs.append(('\t', bold, italic))
            elif tag in (w('br'), w('cr')):
                segs.append(('\n', bold, italic))
            elif tag == w('noBreakHyphen'):
                segs.append(('-', bold, italic))
            elif tag in (w('drawing'), w('pict'), w('object')):
                self.images.append({'name': '(文档内嵌图片)', 'bytes': None, 'width': None, 'height': None})
                segs.append(('[图片%d]' % len(self.images), bold, italic))
            elif tag == w('footnoteReference'):
                segs.append(('[^%s]' % (ch.get(w('id')) or ''), bold, italic))
            elif tag == w('commentReference'):
                segs.append(('[批注%s]' % (ch.get(w('id')) or ''), bold, italic))
        return segs

    def inline_segments(self, container):
        segs = []
        for child in container:
            tag = child.tag
            if tag == w('r'):
                segs.extend(self.run_segments(child))
            elif tag == w('hyperlink'):
                rid = child.get(rx('id'))
                inner = self.inline_segments(child)
                rel = self.rels.get(rid)
                if rel and rel['mode'] == 'External' and rel['target']:
                    inner.append((' (%s)' % rel['target'], False, False))
                segs.extend(inner)
            elif tag in (w('ins'), w('smartTag'), w('sdt'), w('customXml'), w('fldSimple'), w('dir'), w('bdo')):
                if tag == w('ins'):
                    self.revisions['ins'] += 1
                content = child.find(w('sdtContent')) if tag == w('sdt') else child
                if content is not None:
                    segs.extend(self.inline_segments(content))
            elif tag == w('del'):
                self.revisions['del'] += 1
        return segs

    def inline_text(self, p):
        segs = self.inline_segments(p)
        out = []
        for text, bold, italic in segs:
            if not text:
                continue
            lead = text[:len(text) - len(text.lstrip())]
            trail = text[len(text.rstrip()):]
            core = text.strip()
            if not core:
                out.append(text)
                continue
            wrap = ''
            if bold:
                wrap += '**'
            if italic:
                wrap += '*'
            out.append(lead + (wrap + core + wrap[::-1] if wrap else core) + trail)
        return ''.join(out)

    def _style_id(self, p):
        ppr = p.find(w('pPr'))
        if ppr is not None and ppr.find(w('pStyle')) is not None:
            return ppr.find(w('pStyle')).get(w('val'))
        return None

    def is_code_style(self, sid):
        for st in _style_chain(self.styles, sid):
            if re.search(r'code|preformatted', st['name'], re.I):
                return True
        return bool(sid and sid.lower().startswith(('code', 'htmlpre', 'preformatted')))

    def plain_text(self, p):
        """不带加粗斜体记号的文字（表格单元格、页眉页脚、脚注、批注用）。"""
        return ''.join(text for text, _bold, _italic in self.inline_segments(p)).strip()

    def paragraph(self, p, top=True):
        """返回这一段的 Markdown 行（空段落返回 ''）。"""
        ppr = p.find(w('pPr'))
        sid = self._style_id(p)
        text = self.inline_text(p).strip()
        if top:
            num_id, ilvl = _list_info(ppr, sid, self.styles)
            if num_id:
                num = self.nums.get(num_id) or {}
                levels = self.abstract.get(num.get('abstract'), {})
                info = levels.get(ilvl, {'fmt': 'decimal', 'text': '%%%d.' % (ilvl + 1), 'start': 1})
                start = (num.get('overrides') or {}).get(ilvl, info['start'])
                counters = self.counters.setdefault(num_id, {})
                if ilvl not in counters:
                    counters[ilvl] = start - 1 if info['fmt'] != 'bullet' else 0
                marker, sep = '-', ' '
                if info['fmt'] != 'bullet':
                    counters[ilvl] += 1
                    for deeper in [k for k in counters if k > ilvl]:
                        del counters[deeper]
                    lvl_text = info['text'] or ('%%%d.' % (ilvl + 1))
                    marker = re.sub(r'%(\d)', lambda m: _number_text(counters.get(int(m.group(1)) - 1, 1), info['fmt']), lvl_text).rstrip()
                    # 中文序号后面（"一、"）不再补空格
                    sep = '' if marker.endswith(('、', '。', '，', '：')) else ' '
                if not text:
                    return ''
                return '  ' * ilvl + marker + sep + text
            level = _heading_level(self.styles, sid, ppr) if sid else _heading_level(self.styles, None, ppr)
            if level and text:
                return '#' * min(6, level) + ' ' + text
        return text

    def table(self, tbl):
        rows, merged = [], 0
        for tr in tbl.findall(w('tr')):
            cells = []
            for tc in tr.findall(w('tc')):
                span = 1
                tcpr = tc.find(w('tcPr'))
                if tcpr is not None:
                    gs = tcpr.find(w('gridSpan'))
                    if gs is not None and (gs.get(w('val')) or '').isdigit():
                        span = int(gs.get(w('val')))
                    vm = tcpr.find(w('vMerge'))
                    if vm is not None and (vm.get(w('val')) or 'continue') == 'continue':
                        merged += 1
                paras = [self.plain_text(p) for p in tc.findall(w('p'))]
                # 嵌套表格降级成文字
                for sub in tc.findall(w('tbl')):
                    paras.append(' '.join(filter(None, (self.table_row_text(r) for r in sub.findall(w('tr'))))))
                cells.append('<br>'.join(paras).strip())
                for _ in range(span - 1):
                    cells.append('')
            rows.append(cells)
        self.merged_cells += merged
        return md_table(rows), len(rows)

    def table_row_text(self, tr):
        return ' / '.join(self.inline_text(tc).strip() for tc in tr.findall(w('tc')))

    def body(self, root):
        out = []
        body = root.find(w('body'))
        if body is None:
            return ''
        prev = None
        code_lines = []

        def flush_code():
            # 连续的代码样式段落合成一个围栏块，缩进原样保留
            if code_lines:
                out.append('```')
                out.extend(code_lines)
                out.append('```')
                del code_lines[:]
                return True
            return False

        for kind, el in self._blocks(body):
            if kind == 'p':
                if self.is_code_style(self._style_id(el)):
                    code_lines.append(self.inline_text(el).rstrip())
                    continue
                flush_code()
                line = self.paragraph(el)
                if not line:
                    continue
                if prev in ('heading', 'table') and not line.startswith('#'):
                    out.append('')
                out.append(line)
                prev = 'heading' if line.startswith('#') else 'para'
            else:
                flush_code()
                table_md, n_rows = self.table(el)
                self.tables += 1
                out.append('')
                out.append(table_md if table_md else '（空表格）')
                out.append('')
                prev = 'table'
        flush_code()
        return '\n'.join(out).strip()

    def _blocks(self, container):
        for child in container:
            if child.tag == w('p'):
                yield 'p', child
            elif child.tag == w('tbl'):
                yield 'tbl', child
            elif child.tag == w('sdt'):
                content = child.find(w('sdtContent'))
                if content is not None:
                    for item in self._blocks(content):
                        yield item


def _part_text(z, name):
    try:
        root = ET.fromstring(zip_text(z, name)[0])
    except (ET.ParseError, KeyError):
        return ''
    return ' '.join(t.text or '' for t in root.iter(w('t')) if (t.text or '').strip())


def read_docx(z, path):
    rd = _DocxReader(z)
    rd.tables = 0
    rd.merged_cells = 0
    try:
        root = ET.fromstring(zip_text(z, 'word/document.xml')[0])
    except (ET.ParseError, KeyError) as e:
        return {'kind': 'docx', 'markdown': '', 'meta': {}, 'notes': ['不是有效的 .docx 文件（缺少或损坏 word/document.xml：%s）' % e]}
    markdown = rd.body(root)
    paragraph_total = sum(1 for _ in root.iter(w('p')))
    names = z.namelist()
    media = []
    for n in names:
        if n.startswith('word/media/') and not n.endswith('/'):
            data = z.read(n)
            width, height = image_dims(data)
            media.append({'name': n.rsplit('/', 1)[-1], 'bytes': len(data), 'width': width, 'height': height})
    headers = []
    for n in sorted(x for x in names if re.match(r'word/header\d*\.xml$', x)):
        t = _part_text(z, n)
        if t:
            headers.append(t)
    footers = []
    for n in sorted(x for x in names if re.match(r'word/footer\d*\.xml$', x)):
        t = _part_text(z, n)
        if t:
            footers.append(t)
    footnotes = []
    if 'word/footnotes.xml' in names:
        try:
            for fn in ET.fromstring(zip_text(z, 'word/footnotes.xml')[0]).findall(w('footnote')):
                fid = fn.get(w('id')) or ''
                if fid.isdigit() and int(fid) > 0:
                    text = ' '.join(rd.plain_text(p) for p in fn.findall(w('p'))).strip()
                    if text:
                        footnotes.append({'id': fid, 'text': text})
        except ET.ParseError:
            pass
    comments = []
    if 'word/comments.xml' in names:
        anchors = {}
        open_ids = set()
        for el in root.iter():
            if el.tag == w('commentRangeStart'):
                open_ids.add(el.get(w('id')))
                anchors.setdefault(el.get(w('id')), [])
            elif el.tag == w('commentRangeEnd'):
                open_ids.discard(el.get(w('id')))
            elif el.tag == w('t') and open_ids:
                for cid in open_ids:
                    anchors[cid].append(el.text or '')
        try:
            for c in ET.fromstring(zip_text(z, 'word/comments.xml')[0]).findall(w('comment')):
                cid = c.get(w('id')) or ''
                text = ' '.join(rd.plain_text(p) for p in c.findall(w('p'))).strip()
                comments.append({'id': cid, 'author': c.get(w('author')) or '', 'date': c.get(w('date')) or '',
                                 'anchor': ''.join(anchors.get(cid, []))[:200], 'text': text})
        except ET.ParseError:
            pass
    first_heading = next((l for l in markdown.split('\n') if l.startswith('#')), '')
    meta = {
        'paragraphs': paragraph_total, 'nonEmptyParagraphs': len([l for l in markdown.split('\n') if l.strip()]),
        'tables': rd.tables, 'mergedCells': rd.merged_cells, 'images': media, 'inlineImages': len(rd.images),
        'headers': headers, 'footers': footers, 'footnotes': footnotes, 'comments': comments,
        'revisions': rd.revisions, 'title': first_heading.lstrip('# ').strip()[:200],
    }
    extras = []
    if headers:
        extras.append('页眉：' + ' ｜ '.join(headers))
    if footers:
        extras.append('页脚：' + ' ｜ '.join(footers))
    if footnotes:
        extras.append('脚注：\n' + '\n'.join('[^%s] %s' % (f['id'], f['text']) for f in footnotes))
    if comments:
        extras.append('批注：\n' + '\n'.join('[批注%s] %s%s：%s' % (c['id'], ('“%s” ' % c['anchor']) if c['anchor'] else '', c['author'] or '未知作者', c['text']) for c in comments))
    if media or rd.images:
        shown = '、'.join('%s%s' % (m['name'], (' %sx%s' % (m['width'], m['height'])) if m.get('width') else '') for m in media)
        extras.append('图片 %d 张（平台看不到图片内容）%s' % (max(len(media), len(rd.images)), '：' + shown if shown else ''))
    notes = []
    if rd.revisions['ins'] or rd.revisions['del']:
        notes.append('文档带修订：新增 %d 处、删除 %d 处。读出的是接受全部修订后的文字。' % (rd.revisions['ins'], rd.revisions['del']))
    return {'kind': 'docx', 'markdown': markdown, 'meta': meta, 'extras': extras, 'notes': notes}


# ─── xlsx 读取 ───────────────────────────────────────────────────────────

BUILTIN_DATE_FMTS = set(range(14, 23)) | set(range(45, 48))


def _col_index(ref):
    m = re.match(r'([A-Z]+)', ref or '')
    if not m:
        return None
    n = 0
    for ch in m.group(1):
        n = n * 26 + (ord(ch) - 64)
    return n - 1


def _is_date_format(fmt_id, code):
    """自定义格式看格式码（去掉引号文字和 [本地化] 块后还剩年月日时分秒、又没有数字占位）；内置格式查表。"""
    if code:
        stripped = re.sub(r'"[^"]*"|\[[^\]]*\]|\\.', '', code)
        return bool(re.search(r'[ymdhs]', stripped, re.I)) and not bool(re.search(r'[#0]', stripped))
    return fmt_id in BUILTIN_DATE_FMTS


def _excel_date(value, date_1904):
    base = datetime(1904, 1, 1) if date_1904 else datetime(1899, 12, 30)
    try:
        dt = base + timedelta(days=float(value))
    except (OverflowError, ValueError):
        return str(value)
    if dt.hour == 0 and dt.minute == 0 and dt.second == 0 and float(value) == int(float(value)):
        return dt.strftime('%Y-%m-%d')
    return dt.strftime('%Y-%m-%d %H:%M:%S')


def _xlsx_styles(z):
    fmts, xfs = {}, []
    if 'xl/styles.xml' not in z.namelist():
        return fmts, xfs
    try:
        root = ET.fromstring(zip_text(z, 'xl/styles.xml')[0])
    except ET.ParseError:
        return fmts, xfs
    for nf in root.iter(sx('numFmt')):
        fmts[nf.get('numFmtId')] = nf.get('formatCode') or ''
    cellxfs = root.find(sx('cellXfs'))
    if cellxfs is not None:
        for xf in cellxfs.findall(sx('xf')):
            xfs.append(xf.get('numFmtId') or '0')
    return fmts, xfs


def _page_rows(rows_map, start_row, max_rows, max_cols):
    """按起始行 / 行数 / 列数上限取出一页数据行，返回 (rows, last_shown)。新格式（read_xlsx）和老格式（read_xls）共用。"""
    rows, last_shown = [], None
    for r_idx in sorted(rows_map):
        if r_idx < start_row:
            continue
        if len(rows) >= max_rows:
            break
        cols = rows_map[r_idx]
        width = min(max(cols.keys(), default=-1) + 1, max_cols)
        rows.append([cols.get(i, '') for i in range(width)])
        last_shown = r_idx
    return rows, last_shown


def read_xlsx(z, path, options):
    options = options or {}
    try:
        wb = ET.fromstring(zip_text(z, 'xl/workbook.xml')[0])
        rels = ET.fromstring(zip_text(z, 'xl/_rels/workbook.xml.rels')[0])
    except (ET.ParseError, KeyError) as e:
        return {'kind': 'xlsx', 'markdown': '', 'meta': {}, 'notes': ['不是有效的 .xlsx 文件（%s）' % e]}
    rel_map = {rel.get('Id'): rel.get('Target') for rel in rels}
    date_1904 = False
    wbpr = wb.find(sx('workbookPr'))
    if wbpr is not None and (wbpr.get('date1904') or '0') in ('1', 'true'):
        date_1904 = True
    sheets = []
    for sh in wb.iter(sx('sheet')):
        target = rel_map.get(sh.get(rx('id'))) or ''
        if target.startswith('/'):
            target = target[1:]
        elif not target.startswith('xl/'):
            target = 'xl/' + target
        sheets.append({'name': sh.get('name') or '', 'path': target, 'state': sh.get('state') or 'visible',
                       'sheetId': sh.get('sheetId') or ''})
    shared = []
    if 'xl/sharedStrings.xml' in z.namelist():
        try:
            for si in ET.fromstring(zip_text(z, 'xl/sharedStrings.xml')[0]).findall(sx('si')):
                shared.append(''.join(t.text or '' for t in si.iter(sx('t'))))
        except ET.ParseError:
            shared = []
    fmts, xfs = _xlsx_styles(z)
    want = options.get('sheet')
    # 每次给多少：行 / 列上限与起始行都可以由调用方指定（工具层用环境变量给默认值，模型每次调用还能再调）
    max_rows = max(1, min(int(options.get('maxRows') or 200), 20000))
    max_cols = max(1, min(int(options.get('maxCols') or 64), 1024))
    start_row = max(1, int(options.get('startRow') or 1))
    parts, sheet_meta = [], []
    for idx, sh in enumerate(sheets, 1):
        if want is not None and str(want) not in (sh['name'], str(idx)):
            continue
        if sh['path'] not in z.namelist():
            continue
        try:
            ws = ET.fromstring(zip_text(z, sh['path'])[0])
        except ET.ParseError:
            sheet_meta.append({'name': sh['name'], 'error': '工作表损坏'})
            continue
        rows_map, formulas, hidden_rows, max_col = {}, 0, 0, -1
        for row in ws.iter(sx('row')):
            if (row.get('hidden') or '0') in ('1', 'true'):
                hidden_rows += 1
            for c in row.findall(sx('c')):
                ref = c.get('r') or ''
                col = _col_index(ref)
                if col is None:
                    continue
                if col > max_col:
                    max_col = col
                r_attr = row.get('r')
                r_idx = int(r_attr) if r_attr and r_attr.isdigit() else len(rows_map) + 1
                ctype = c.get('t') or 'n'
                s_idx = c.get('s')
                fmt_id = xfs[int(s_idx)] if s_idx is not None and s_idx.isdigit() and int(s_idx) < len(xfs) else '0'
                f_el = c.find(sx('f'))
                v_el = c.find(sx('v'))
                is_ = c.find(sx('is'))
                value = None
                if ctype == 's' and v_el is not None and v_el.text is not None:
                    try:
                        value = shared[int(v_el.text)]
                    except (ValueError, IndexError):
                        value = v_el.text
                elif ctype == 'inlineStr' and is_ is not None:
                    value = ''.join(t.text or '' for t in is_.iter(sx('t')))
                elif ctype == 'b' and v_el is not None:
                    value = 'TRUE' if (v_el.text or '0') in ('1', 'true') else 'FALSE'
                elif ctype == 'e' and v_el is not None:
                    value = v_el.text or ''
                elif v_el is not None and v_el.text not in (None, ''):
                    text = v_el.text
                    if _is_date_format(fmt_id, fmts.get(fmt_id)):
                        value = _excel_date(text, date_1904)
                    else:
                        try:
                            num = float(text)
                            code = fmts.get(fmt_id) or ''
                            if '%' in code:
                                value = '%g%%' % (num * 100)  # 单元格格式是百分比：按百分比给
                            else:
                                value = str(int(num)) if num.is_integer() and abs(num) < 1e15 else ('%g' % num)
                        except ValueError:
                            value = text
                cell = '' if value is None else str(value)
                if f_el is not None:
                    formulas += 1
                    ftext = f_el.text or ''
                    if not ftext and f_el.get('si') is not None:
                        ftext = '（共享公式）'
                    ftext = ftext.strip()
                    cell = ('=' + ftext + (' → ' + cell if cell else '')) if ftext else cell
                rows_map.setdefault(r_idx, {})[col] = cell
        merges = []
        mc = ws.find(sx('mergeCells'))
        if mc is not None:
            for m in mc.findall(sx('mergeCell')):
                merges.append(m.get('ref') or '')
        cols_truncated = max_col + 1 > max_cols
        total = len(rows_map)
        rows, last_shown = _page_rows(rows_map, start_row, max_rows, max_cols)
        remaining = sum(1 for r_idx in rows_map if last_shown is not None and r_idx > last_shown)
        truncated = (last_shown is not None and remaining > 0) or (start_row > 1 and any(r_idx < start_row for r_idx in rows_map)) or cols_truncated
        sh_meta = {'name': sh['name'], 'rows': total, 'columns': max_col + 1, 'startRow': start_row, 'shownRows': len(rows),
                   'hidden': sh['state'] not in ('visible', ''), 'mergedRanges': len(merges), 'formulas': formulas,
                   'hiddenRows': hidden_rows, 'truncated': truncated}
        sheet_meta.append(sh_meta)
        title = '# Sheet：%s' % sh['name']
        if sh['state'] not in ('visible', ''):
            title += '（隐藏）'
        body = md_table(rows) if rows else ('（这一段没有数据行）' if total else '（空表）')
        if truncated:
            body += '\n\n（这张表共 %d 个有数据的行，这次%s显示 %d 行' % (total, ('从第 %d 行起' % start_row) if start_row > 1 else '', len(rows))
            if remaining > 0:
                body += '；接着读用 startRow=%d' % (last_shown + 1)
            body += '；一次最多 maxRows=%d 行，列数用 maxCols 调）' % max_rows
        if cols_truncated:
            body += '\n\n（这张表有 %d 列，只显示前 %d 列；要更多用 maxCols 参数）' % (max_col + 1, max_cols)
        if merges:
            body += '\n\n合并单元格 %d 处：%s' % (len(merges), '、'.join(merges[:20]) + ('…' if len(merges) > 20 else ''))
        parts.append(title + '\n\n' + body)
    if not parts:
        parts.append('（没有可读的工作表）')
    meta = {'sheets': sheet_meta, 'sheetCount': len(sheets), 'date1904': date_1904}
    notes = []
    if want is None and len(sheets) > 1:
        notes.append('共 %d 个 sheet；每张默认每次给 %d 行，需要更多用 sheet + maxRows / startRow 参数。' % (len(sheets), max_rows))
    return {'kind': 'xlsx', 'markdown': '\n\n'.join(parts), 'meta': meta, 'notes': notes}


# ─── pptx 读取 ───────────────────────────────────────────────────────────

def _ppt_shape_text(sp):
    lines = []
    tx = sp.find(px('txBody'))
    if tx is None:
        return lines, False, None
    ph = sp.find('%s/%s/%s' % (px('nvSpPr'), px('nvPr'), px('ph')))
    ph_type = ph.get('type') if ph is not None else None
    for para in tx.findall(ax('p')):
        text = ''.join(t.text or '' for t in para.iter(ax('t'))).strip()
        if not text:
            continue
        ppr = para.find(ax('pPr'))
        is_bullet = False
        if ppr is not None and (ppr.find(ax('buChar')) is not None or ppr.find(ax('buAutoNum')) is not None):
            is_bullet = True
        lines.append(('- ' if is_bullet else '') + text)
    return lines, ph_type in ('title', 'ctrTitle'), ph_type


def _ppt_table_text(tbl):
    rows = []
    for tr in tbl.findall(ax('tr')):
        rows.append([''.join(t.text or '' for t in tc.iter(ax('t'))).strip() for tc in tr.findall(ax('tc'))])
    return md_table(rows)


def read_pptx(z, path):
    try:
        pres = ET.fromstring(zip_text(z, 'ppt/presentation.xml')[0])
        rels = ET.fromstring(zip_text(z, 'ppt/_rels/presentation.xml.rels')[0])
    except (ET.ParseError, KeyError) as e:
        return {'kind': 'pptx', 'markdown': '', 'meta': {}, 'notes': ['不是有效的 .pptx 文件（%s）' % e]}
    rel_map = {rel.get('Id'): {'target': rel.get('Target') or '', 'type': rel.get('Type') or ''} for rel in rels}
    slides = []
    sld_list = pres.find(px('sldIdLst'))
    if sld_list is not None:
        for sld in sld_list.findall(px('sldId')):
            rel = rel_map.get(sld.get(rx('id')))
            if not rel:
                continue
            target = rel['target']
            if target.startswith('/'):
                target = target[1:]
            elif not target.startswith('ppt/'):
                target = 'ppt/' + target
            slides.append(target)
    parts = []
    total_notes = 0
    for n, slide_path in enumerate(slides, 1):
        try:
            root = ET.fromstring(zip_text(z, slide_path)[0])
        except (ET.ParseError, KeyError):
            parts.append('## 第 %d 页（读不出）' % n)
            continue
        title, bullets = None, []
        for el in root.iter():
            if el.tag == px('sp'):
                lines, is_title, ph_type = _ppt_shape_text(el)
                if is_title and title is None:
                    title = ' '.join(l.lstrip('- ').strip() for l in lines) or None
                else:
                    bullets.extend(lines)
            elif el.tag == px('graphicFrame'):
                tbl = el.find('%s/%s' % (ax('graphic'), ax('graphicData')))
                for t in (tbl.findall(ax('tbl')) if tbl is not None else []):
                    bullets.append(_ppt_table_text(t))
        notes = ''
        rel_name = os.path.join(os.path.dirname(slide_path), '_rels', os.path.basename(slide_path) + '.rels').replace('\\', '/')
        if rel_name in z.namelist():
            try:
                for rel in ET.fromstring(zip_text(z, rel_name)[0]):
                    if (rel.get('Type') or '').endswith('/notesSlide'):
                        nt = rel.get('Target') or ''
                        if nt.startswith('/'):
                            nt = nt[1:]
                        else:
                            nt = os.path.normpath(os.path.join(os.path.dirname(slide_path), nt)).replace('\\', '/')
                        if nt in z.namelist():
                            notes = ' '.join(t.text or '' for t in ET.fromstring(zip_text(z, nt)[0]).iter(ax('t')) if (t.text or '').strip())
            except ET.ParseError:
                notes = ''
        heading = '## 第 %d 页%s' % (n, '：' + title if title else '')
        body = '\n'.join(bullets) if bullets else '（没有文字）'
        parts.append(heading + '\n\n' + body + ('\n\n备注：' + notes if notes else ''))
        if notes:
            total_notes += 1
    meta = {'slides': len(slides), 'notes': total_notes}
    return {'kind': 'pptx', 'markdown': '\n\n'.join(parts) if parts else '（没有幻灯片）', 'meta': meta, 'notes': []}


# ─── zip / pdf / image / text ───────────────────────────────────────────

ZIP_MEMBER_MAX_BYTES = 16 * 1024 * 1024  # 压缩包成员解压后的上限
RAW_PART_MAX_CHARS = 200_000            # 看原始部件（XML、纯文本成员）时最多给多少字符


def _bytes_kind(data):
    """一段文件字节是什么：docx / xlsx / pptx / zip / pdf / image / binary / text（和 sniff_kind 同一套规则，只是不看路径）。"""
    if data[:4] == b'PK\x03\x04':
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as z:
                names = z.namelist()[:200]
        except (zipfile.BadZipFile, OSError):
            return 'binary'
        for prefix, kind in ZIP_KIND_BY_PREFIX:
            if any(n.startswith(prefix) for n in names):
                return kind
        return 'zip'
    if data[:4] == b'%PDF':
        return 'pdf'
    if data[:8] == b'\x89PNG\r\n\x1a\n' or data[:3] == b'\xff\xd8\xff' or data[:6] in (b'GIF87a', b'GIF89a') or data[:2] == b'BM':
        return 'image'
    if data[:4] in (b'\xff\xfe\x00\x00', b'\x00\x00\xfe\xff') or data[:2] in (b'\xff\xfe', b'\xfe\xff'):
        return 'text'
    if b'\x00' in data[:8192]:
        return 'binary'
    return 'text'


def _text_result(text, encoding, bad, nbytes, ext, options=None):
    """解好码的文本 → 结果。CSV / TSV 转成表，其余原文；行数上限与读 Excel 时同一个参数。"""
    options = options or {}
    notes = []
    if bad:
        notes.append('有 %d 个字节解不出来，可能不是文本文件或编码不常见。' % bad)
    meta = {'encoding': encoding, 'bytes': nbytes, 'lines': text.count('\n') + 1}
    if ext in ('.csv', '.tsv'):
        import csv as _csv
        try:
            rows = list(_csv.reader(text.splitlines(), delimiter='\t' if ext == '.tsv' else ','))
        except _csv.Error:
            rows = []
        rows = [r for r in rows if any(c.strip() for c in r)]
        if rows:
            limit = max(1, min(int(options.get('maxRows') or 200), 20000))
            start = max(1, int(options.get('startRow') or 1))  # 表头是第 1 行，所以数据从 startRow=2 起
            body = rows[1:]
            picked = body[max(0, start - 2):][:limit]
            shown = [rows[0]] + picked
            meta.update({'rows': len(rows), 'columns': max(len(r) for r in rows)})
            md = md_table(shown)
            if len(picked) < len(body):
                md += '\n\n（共 %d 行数据，这次%s显示 %d 行；要更多用 maxRows / startRow 参数）' % (
                    len(body), ('从第 %d 行起' % start) if start > 2 else '', len(picked))
            return {'kind': 'text', 'markdown': md, 'meta': meta, 'notes': notes}
    return {'kind': 'text', 'markdown': text, 'meta': meta, 'notes': notes}


def read_bytes(data, name, options=None):
    """一段文件字节（压缩包里的成员）→ 按类型解析。name 只用来参考扩展名。"""
    options = options or {}
    kind = _bytes_kind(data)
    ext = os.path.splitext(name)[1].lower()
    if kind in ('docx', 'xlsx', 'pptx', 'zip'):
        inner = {k: v for k, v in options.items() if k != 'entry'}  # entry 说的是外层那个包，不往里传
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            if kind == 'docx':
                return read_docx(z, name)
            if kind == 'xlsx':
                return read_xlsx(z, name, inner)
            if kind == 'pptx':
                return read_pptx(z, name)
            return read_zip(z, name, inner)
    if kind == 'pdf':
        return extract_pdf(data, options)
    if kind == 'image':
        width, height = image_dims(data)
        return {'kind': 'image', 'markdown': '', 'meta': {'width': width, 'height': height} if width else {},
                'notes': ['平台看不到图片内容（没有图像通道，也没有 OCR）。']}
    if kind == 'binary':
        return {'kind': 'binary', 'markdown': '', 'meta': {'bytes': len(data)}, 'notes': ['二进制文件，不解析。']}
    text, encoding, bad = decode_bytes(data)
    total = len(text)
    if total > RAW_PART_MAX_CHARS:
        text = text[:RAW_PART_MAX_CHARS]
    res = _text_result(text, encoding, bad, len(data), ext, options)
    if total > RAW_PART_MAX_CHARS:
        res['meta'] = dict(res.get('meta') or {}, chars=total)
        res['notes'] = res['notes'] + ['共 %d 字符，只显示前 %d 个。' % (total, RAW_PART_MAX_CHARS)]
    return res


def read_zip(z, path, options):
    """压缩包：不给 entry 就列目录；给了就读那个成员——文本直接给，Word / Excel / PPT / PDF 成员当场解析，
    不需要先解压到磁盘。Office 文件（docx / xlsx / pptx）本身也是 zip，带 entry 时走这里看它的原始部件（如 xl/styles.xml）。"""
    options = options or {}
    infos = [i for i in z.infolist() if not i.is_dir()]
    names = {i.filename: i for i in infos}
    entry = options.get('entry')
    if entry:
        entry = str(entry).lstrip('/')
        # "成员/里面路径"：成员是 Office 文件（本身是 zip）或另一个压缩包时，斜杠后面的是它里面的部件 / 成员
        member, inner = entry, ''
        cuts = [i for i, ch in enumerate(entry) if ch == '/']
        for cut in reversed(cuts):
            if entry[:cut] in names:
                member, inner = entry[:cut], entry[cut + 1:]
                break
        info = names.get(member)
        if info is None:
            # 大小写、目录前缀不敏感再找一次（模型写的名字常常和包里的差一点）
            cands = [n for n in names if n.lower() == member.lower() or n.lower().endswith('/' + member.lower())]
            if len(cands) == 1:
                member = cands[0]
                info = names[member]
            else:
                named = [n for n in names if n.lower().endswith(member.lower())]
                shown = cands or named
                inside = '。这个包里有：' if os.path.splitext(path)[1].lower() == '.zip' else '。这个文件里有这些部件：'
                return {'kind': 'zip', 'markdown': '', 'meta': {'entries': len(infos)}, 'notes': [
                    '压缩包里没有 %s%s' % (member, ('；名字相近的有：%s' % '、'.join(shown[:8])) if shown else inside + '、'.join(n for n in names)[:400])]}
        if info.file_size > ZIP_MEMBER_MAX_BYTES:
            return {'kind': 'zip', 'markdown': '', 'meta': {'entries': len(infos), 'entry': entry}, 'notes': [
                '%s 解压后有 %d 字节，超过 %d MB 上限，不读。' % (member, info.file_size, ZIP_MEMBER_MAX_BYTES // (1024 * 1024))]}
        data = z.read(info)
        where = '读的是 %s 里的成员 %s' % (os.path.basename(path), member)
        if inner and _bytes_kind(data) in ('docx', 'xlsx', 'pptx', 'zip'):
            # 往里看一层：成员里的部件（如 包.zip/表.xlsx/xl/styles.xml）或内层压缩包的成员
            with zipfile.ZipFile(io.BytesIO(data)) as nested:
                res = read_zip(nested, member, dict(options, entry=inner))
            res['notes'] = [where] + res.get('notes', [])
            res['meta'] = dict(res.get('meta') or {}, entry=entry)
            return res
        res = read_bytes(data, member, options)
        res['notes'] = [where] + res.get('notes', [])
        res['meta'] = dict(res.get('meta') or {}, entry=entry)
        return res
    shown = infos[:1000]
    rows = [['名称', '大小（字节）']] + [[i.filename, str(i.file_size)] for i in shown]
    notes = []
    if len(infos) > 1000:
        notes.append('共 %d 个成员，只列出前 1000 个。' % len(infos))
    notes.append('用 entry 参数读其中一个成员（如 entry="README.txt"）；成员是 Word / Excel / PPT / PDF 时会直接解析。')
    docs = [i.filename for i in infos if i.filename.lower().endswith(('.docx', '.xlsx', '.pptx', '.pdf', '.csv', '.txt', '.md', '.json'))]
    if docs:
        notes.append('可读的成员：' + '、'.join(docs[:15]) + ('…' if len(docs) > 15 else ''))
    return {'kind': 'zip', 'markdown': md_table(rows), 'meta': {'entries': len(infos)}, 'notes': notes}


# ─── PDF：文字层提取（可选依赖：本机装了 PyMuPDF 或 pypdf 哪个就用哪个；都没装就如实说明）────────
#
# PDF 里的文字不是按字符存的：每页是一串"把某字体的第几个字形画在某个坐标"的指令，字形编号要到字体表里查才知道是哪个字，
# 常常还压缩过。Python 标准库没有 PDF 解析器，所以这一项要靠可选的第三方库。扫描件根本没有文字层（只有图片），
# 哪个库都读不出来，得靠 OCR；加密的要密码。这些都如实告诉模型，不让它去猜。

PDF_MAX_PAGES_PER_CALL = 50
# 扫描页按图片附给模型（模型配置开了"支持图片"时）：每次最多渲染几页、多少 dpi
PDF_RENDER_MAX_PAGES = 6
PDF_RENDER_DPI = 96


def _pdf_backend():
    """返回 (名字, 模块, 来源)。来源 = bundled（随仓库带的）/ installed（本机 pip 装的）。
    环境变量 CORAL_PDF_BACKEND 可强制指定：pymupdf | pypdf | off（测试与排错用）。
    自动选时先 PyMuPDF（装了的话文字更整齐），没有就用 pypdf——它随仓库带，任何机器都有。"""
    forced = (os.environ.get('CORAL_PDF_BACKEND') or '').strip().lower()
    if forced == 'off':
        return None, None, None
    order = ['pymupdf', 'pypdf'] if forced not in ('pypdf', 'pymupdf') else [forced]
    for name in order:
        try:
            if name == 'pymupdf':
                import fitz  # type: ignore
                return name, fitz, 'installed'
            if name == 'pypdf':
                import pypdf  # type: ignore
                here = os.path.dirname(os.path.dirname(os.path.abspath(pypdf.__file__)))
                return name, pypdf, ('bundled' if os.path.normcase(here) == os.path.normcase(os.path.abspath(VENDOR_DIR)) else 'installed')
        except Exception:
            continue
    return None, None, None


def _pdf_pages_spec(spec, total):
    """'1-3,5,8-' → 要读的页码集合（从 1 数）。不合法或没给 → None（= 从头读 PDF_MAX_PAGES_PER_CALL 页）。"""
    if spec in (None, '', 'all', '*'):
        return None
    pages = set()
    for part in re.split(r'[,，\s]+', str(spec).strip()):
        if not part:
            continue
        m = re.match(r'^(\d+)(?:\s*-\s*(\d+)?)?$', part)
        if not m:
            return None
        a = int(m.group(1))
        b = int(m.group(2)) if m.group(2) else (total if '-' in part else a)
        for n in range(max(1, a), min(total, b) + 1):
            pages.add(n)
    return sorted(pages) or None


def extract_pdf(source, options=None):
    """source = 文件路径（str）或 PDF 文件的字节。返回 kind=pdf 的结果；没有解析库时正文为空、notes 里给安装提示。"""
    options = options or {}
    data = source if isinstance(source, (bytes, bytearray)) else None
    meta = {}
    try:
        if data is None:
            with open(source, 'rb') as f:
                data = f.read(4 * 1024 * 1024)
        # /Type /Page 后面不能跟字母（排除 /Pages）；可以跟 / 或 > 或空白
        est_pages = len(re.findall(rb'/Type\s*/Page(?![A-Za-z0-9])', data))
        if est_pages:
            meta['pages'] = est_pages
        if re.search(rb'/Encrypt', data[:65536]):
            meta['encrypted'] = True
    except OSError:
        pass
    backend, mod, backend_from = _pdf_backend()
    if backend is None:
        forced = (os.environ.get('CORAL_PDF_BACKEND') or '').strip().lower() == 'off'
        notes = []
        if meta.get('pages'):
            notes.append('约 %d 页。' % meta['pages'])
        if meta.get('encrypted'):
            notes.append('文件已加密，需要密码。')
        notes.append('没有找到能读 PDF 文字的解析库，读不了文字层。')
        notes.append('随仓库带的 pypdf 应该在 skills/_lib/vendor 里，请确认它还在；或者 pip install pypdf（纯 Python）。扫描件没有文字层，有库也要靠看图或 OCR。')
        if forced:
            notes.append('（这次是 CORAL_PDF_BACKEND=off 把提取关掉了）')
        return {'kind': 'pdf', 'markdown': '', 'meta': meta, 'notes': notes}

    rendered = []
    try:
        if backend == 'pymupdf':
            doc = mod.open(stream=data, filetype='pdf') if isinstance(source, (bytes, bytearray)) else mod.open(source)
            if doc.needs_pass:
                pw = options.get('password')
                if not pw or not doc.authenticate(str(pw)):
                    return {'kind': 'pdf', 'markdown': '', 'meta': dict(meta, encrypted=True),
                            'notes': ['文件已加密，需要密码。有密码的话用 password 参数带上再读。']}
            total = doc.page_count
            wanted = _pdf_pages_spec(options.get('pages'), total) or list(range(1, min(total, PDF_MAX_PAGES_PER_CALL) + 1))
            parts, page_chars, scanned = [], {}, []
            for n in wanted:
                page = doc[n - 1]
                text = (page.get_text('text') or '').strip()
                page_chars[n] = len(text)
                if len(text) < 20:
                    scanned.append(n)
                    # 模型能看图时把没有文字层的页渲染成图片附过去（最多几页，再多分次读）
                    if options.get('render') and len(rendered) < PDF_RENDER_MAX_PAGES:
                        try:
                            pix = page.get_pixmap(dpi=PDF_RENDER_DPI)
                            rendered.append({'name': '第%d页.png' % n, 'mimeType': 'image/png',
                                             'dataBase64': base64.b64encode(pix.tobytes('png')).decode('ascii')})
                        except Exception:
                            pass
                parts.append('## 第 %d 页\n\n%s' % (n, text or '（这一页没有文字：可能是扫描件、纯图片或空白页）'))
            doc.close()
        else:
            # pypdf 不认原始字节（要能 seek 的文件式对象），PyMuPDF 认：字节入口（压缩包成员、网页 PDF）统一包成 BytesIO
            reader = mod.PdfReader(io.BytesIO(data)) if isinstance(source, (bytes, bytearray)) else mod.PdfReader(source)
            if reader.is_encrypted:
                pw = options.get('password')
                try:
                    ok = reader.decrypt(str(pw)) if pw else 0
                except Exception:
                    ok = 0
                if not ok:
                    return {'kind': 'pdf', 'markdown': '', 'meta': dict(meta, encrypted=True),
                            'notes': ['文件已加密，需要密码。有密码的话用 password 参数带上再读。']}
            total = len(reader.pages)
            wanted = _pdf_pages_spec(options.get('pages'), total) or list(range(1, min(total, PDF_MAX_PAGES_PER_CALL) + 1))
            parts, page_chars, scanned = [], {}, []
            for n in wanted:
                try:
                    text = (reader.pages[n - 1].extract_text() or '').strip()
                except Exception:
                    text = ''
                page_chars[n] = len(text)
                if len(text) < 20:
                    scanned.append(n)
                parts.append('## 第 %d 页\n\n%s' % (n, text or '（这一页没有文字：可能是扫描件、纯图片或空白页）'))
    except Exception as e:
        return {'kind': 'pdf', 'markdown': '', 'meta': meta, 'notes': ['PDF 解析失败：%s' % e]}

    notes = []
    truncated = total > len(wanted)
    if truncated:
        last = wanted[-1]
        notes.append('共 %d 页，这次读了第 %d～%d 页。后面的用 pages 参数接着读（如 pages="%d-"）。' % (total, wanted[0], last, last + 1))
    if scanned:
        shown = '、'.join(str(n) for n in scanned[:20]) + ('…' if len(scanned) > 20 else '')
        notes.append('第 %s 页几乎没有文字，多半是扫描件或纯图片（没有文字层），读不出来；要其中的内容需要模型看图或文字版。' % shown)
    meta = {
        'pages': total, 'readPages': len(wanted), 'encrypted': False, 'backend': backend, 'backendFrom': backend_from,
        'textChars': sum(page_chars.values()), 'scannedPages': scanned, 'truncated': truncated,
    }
    return {'kind': 'pdf', 'markdown': '\n\n'.join(parts), 'meta': meta, 'notes': notes, **({'images': rendered} if rendered else {})}


def read_pdf(path, options=None):
    return extract_pdf(path, options)


def read_image(path, head_bytes):
    notes = ['平台看不到图片内容（没有图像通道，也没有 OCR）。需要其中的文字，请提供文字版或先把图片转成文字。']
    meta = {}
    try:
        with open(path, 'rb') as f:
            data = f.read()
        width, height = image_dims(data)
        if width:
            meta['width'], meta['height'] = width, height
            notes.insert(0, '图片 %s×%s 像素，%d 字节。' % (width, height, len(data)))
    except OSError:
        pass
    return {'kind': 'image', 'markdown': '', 'meta': meta, 'notes': notes}


def read_text(path, ext, options=None):
    with open(path, 'rb') as f:
        data = f.read()
    text, encoding, bad = decode_bytes(data)
    return _text_result(text, encoding, bad, len(data), ext, options)


def _a1_ref(clo, rlo, chi, rhi):
    """(列起, 行起, 列止, 行止)（都不含止）→ A1:C2 这种写法。"""
    def colname(c):
        s = ''
        c += 1
        while c:
            c, rem = divmod(c - 1, 26)
            s = chr(65 + rem) + s
        return s
    return '%s%d:%s%d' % (colname(clo), rlo + 1, colname(chi - 1), rhi)


XLS_CELL_BUDGET = 2_000_000


def read_xls(path, options=None):
    """老版 Excel（.xls，BIFF 5 / 8）：用随仓库带的 xlrd 读，输出和 read_xlsx 同一种结构。
    xlrd 给的是单元格的值：公式的原文读不出来（只有算好的结果）。xlrd 带不进来时返回 None（调用方再走办公软件转换）。"""
    try:
        import xlrd  # type: ignore
    except Exception:
        return None
    options = options or {}
    try:
        try:
            book = xlrd.open_workbook(path, formatting_info=True)
        except NotImplementedError:  # BIFF5（Excel 5 / 95）不支持格式信息：不带格式再开一次
            book = xlrd.open_workbook(path)
    except Exception as e:
        msg = str(e)
        if 'encrypt' in msg.lower() or 'password' in msg.lower():
            notes = ['这个老版 Excel 文件加了密码，读不了。有密码的话先在办公软件里去掉密码或另存为 .xlsx。']
        else:
            notes = ['不是有效的 .xls 文件（%s）。' % msg[:200]]
        return {'kind': 'xlsx', 'markdown': '', 'meta': {'sheets': [], 'sheetCount': 0, 'legacy': '.xls'}, 'notes': notes}
    want = options.get('sheet')
    max_rows = max(1, min(int(options.get('maxRows') or 200), 20000))
    max_cols = max(1, min(int(options.get('maxCols') or 64), 1024))
    start_row = max(1, int(options.get('startRow') or 1))
    date_1904 = book.datemode == 1
    error_text = getattr(xlrd, 'error_text_from_code', {}) or {}
    parts, sheet_meta = [], []
    budget = XLS_CELL_BUDGET
    for idx, sh in enumerate(book.sheets(), 1):
        if want is not None and str(want) not in (sh.name, str(idx)):
            continue
        rows_map, max_col, hidden_rows = {}, -1, 0
        for r in range(sh.nrows):
            rlen = sh.row_len(r)
            if not rlen:
                continue
            info = sh.rowinfo_map.get(r) if getattr(sh, 'rowinfo_map', None) else None
            if info is not None and getattr(info, 'hidden', 0):
                hidden_rows += 1
            last_col = min(rlen, max_cols + 4)  # 多看几列，好如实报"列数超了"
            max_col = max(max_col, rlen - 1)
            budget -= last_col
            if budget < 0:
                break
            for c in range(last_col):
                ctype = sh.cell_type(r, c)
                if ctype in (xlrd.XL_CELL_EMPTY, xlrd.XL_CELL_BLANK):
                    continue
                value = sh.cell_value(r, c)
                if ctype == xlrd.XL_CELL_DATE:
                    try:
                        cell = _excel_date(str(value), date_1904)
                    except Exception:
                        cell = str(value)
                elif ctype == xlrd.XL_CELL_NUMBER:
                    fmt = ''
                    try:
                        xf = book.xf_list[sh.cell_xf_index(r, c)]
                        fmt = (book.format_map.get(xf.format_key).format_str if book.format_map.get(xf.format_key) else '') or ''
                    except Exception:
                        fmt = ''
                    if '%' in fmt:
                        cell = '%g%%' % (value * 100)
                    elif float(value).is_integer() and abs(value) < 1e15:
                        cell = str(int(value))
                    else:
                        cell = '%g' % value
                elif ctype == xlrd.XL_CELL_BOOLEAN:
                    cell = 'TRUE' if value else 'FALSE'
                elif ctype == xlrd.XL_CELL_ERROR:
                    cell = error_text.get(value, '#ERR') if isinstance(value, int) else str(value)
                else:
                    cell = '' if value is None else str(value)
                rows_map.setdefault(r + 1, {})[c] = cell
        merges = [(clo, rlo, chi, rhi) for (rlo, rhi, clo, chi) in (getattr(sh, 'merged_cells', None) or [])]
        cols_truncated = max_col + 1 > max_cols
        total = len(rows_map)
        rows, last_shown = _page_rows(rows_map, start_row, max_rows, max_cols)
        remaining = sum(1 for r_idx in rows_map if last_shown is not None and r_idx > last_shown)
        truncated = (last_shown is not None and remaining > 0) or (start_row > 1 and any(r_idx < start_row for r_idx in rows_map)) or cols_truncated
        sh_meta = {'name': sh.name, 'rows': total, 'columns': max_col + 1, 'startRow': start_row, 'shownRows': len(rows),
                   'hidden': bool(sh.visibility), 'mergedRanges': len(merges), 'hiddenRows': hidden_rows, 'truncated': truncated}
        sheet_meta.append(sh_meta)
        title = '# Sheet：%s' % sh.name
        if sh.visibility:
            title += '（隐藏）'
        body = md_table(rows) if rows else ('（这一段没有数据行）' if total else '（空表）')
        if truncated:
            body += '\n\n（这张表共 %d 个有数据的行，这次%s显示 %d 行' % (total, ('从第 %d 行起' % start_row) if start_row > 1 else '', len(rows))
            if remaining > 0:
                body += '；接着读用 startRow=%d' % (last_shown + 1)
            body += '；一次最多 maxRows=%d 行，列数用 maxCols 调）' % max_rows
        if cols_truncated:
            body += '\n\n（这张表有 %d 列，只显示前 %d 列；要更多用 maxCols 参数）' % (max_col + 1, max_cols)
        if merges:
            body += '\n\n合并单元格 %d 处：%s' % (len(merges), '、'.join(_a1_ref(*m) for m in merges[:20]) + ('…' if len(merges) > 20 else ''))
        parts.append(title + '\n\n' + body)
    if not parts:
        parts.append('（没有可读的工作表）')
    meta = {'sheets': sheet_meta, 'sheetCount': book.nsheets, 'date1904': date_1904, 'legacy': '.xls'}
    notes = []
    if want is None and book.nsheets > 1:
        notes.append('共 %d 个 sheet；每张默认每次给 %d 行，需要更多用 sheet + maxRows / startRow 参数。' % (book.nsheets, max_rows))
    return {'kind': 'xlsx', 'markdown': '\n\n'.join(parts), 'meta': meta, 'notes': notes}


# ─── 老版 Word（.doc）与 PowerPoint（.ppt）：标准库的简化解析 ─────────────────────────────────────────────────────
#
# 这两种格式是一整块二进制（OLE 复合文档里装着各自的记录流），没有能随仓库带的纯 Python 库，也不靠办公软件：
#  · Word 97～2003：按文件头里的"片段表"把正文取出来；段落、表格单元格、行尾的分隔符都在文字流里，
#    表格的边界再对照段落属性（fInTable / fTtp）确认一次。读得出正文、表格、页眉页脚和脚注里的文字；
#    标题层级、列表编号、批注的锚点、版式读不出。
#  · PowerPoint 97～2003：按"持久目录"找到每一页，把页里的文字块按顺序取出来，备注同理；表格只能按单元格顺序读出。
# 读不出来（更老的结构、加密、损坏）就返回 None，调用方再去想别的办法。

class _Cfb:
    """OLE 复合文档（MS-CFB）的最小读取器：按名字取流。512 字节扇区（v3）和 4096 字节扇区（v4）都认，小流也认。"""

    def __init__(self, data):
        if len(data) < 512 or data[:8] != bytes.fromhex('d0cf11e0a1b11ae1'):
            raise ValueError('不是 OLE 复合文档')
        self.data = data
        sector_shift, mini_shift = struct.unpack_from('<HH', data, 30)
        if sector_shift not in (9, 12):
            raise ValueError('扇区大小不对')
        self.ssize, self.msize = 1 << sector_shift, 1 << mini_shift
        num_fat, first_dir = struct.unpack_from('<II', data, 44)
        mini_cutoff, first_minifat, num_minifat, first_difat, num_difat = struct.unpack_from('<IIIII', data, 56)
        per = self.ssize // 4
        difat = list(struct.unpack_from('<109I', data, 76))
        nxt = first_difat
        guard = 0
        while nxt not in (0xFFFFFFFE, 0xFFFFFFFF) and guard < 10000 and num_difat:
            guard += 1
            sec = self._sector(nxt)
            entries = struct.unpack('<%dI' % per, sec)
            difat.extend(entries[:-1])
            nxt = entries[-1]
        self.fat = []
        for fs in difat:
            if fs in (0xFFFFFFFE, 0xFFFFFFFF) or len(self.fat) >= num_fat * per:
                continue
            self.fat.extend(struct.unpack('<%dI' % per, self._sector(fs)))
        if not self.fat:
            raise ValueError('FAT 是空的')
        self.entries = {}
        directory = self._chain(first_dir)
        for off in range(0, len(directory) - 127, 128):
            e = directory[off:off + 128]
            nlen, = struct.unpack_from('<H', e, 64)
            if nlen < 2 or e[66] == 0:
                continue
            name = e[:nlen - 2].decode('utf-16-le', 'replace')
            start, = struct.unpack_from('<I', e, 116)
            size = struct.unpack_from('<Q', e, 120)[0]
            if sector_shift == 9:
                size &= 0xFFFFFFFF
            self.entries[name] = (e[66], start, size)
        root = next((v for v in self.entries.values() if v[0] == 5), None)
        if root is None:
            raise ValueError('没有根目录项')
        self.mini_cutoff = max(mini_cutoff, 4096) if mini_cutoff else 4096
        self.mini_stream = self._chain(root[1])[:root[2]] if root[2] else b''
        self.minifat = []
        if num_minifat:
            mf = self._chain(first_minifat)
            self.minifat = list(struct.unpack('<%dI' % (len(mf) // 4), mf[:len(mf) // 4 * 4]))

    def _sector(self, n):
        off = (n + 1) * self.ssize
        return self.data[off:off + self.ssize]

    def _chain(self, start, fat=None, get=None):
        fat = self.fat if fat is None else fat
        get = self._sector if get is None else get
        out, n, seen = [], start, set()
        while n not in (0xFFFFFFFE, 0xFFFFFFFF) and n not in seen and n < len(fat):
            seen.add(n)
            out.append(get(n))
            n = fat[n]
        return b''.join(out)

    def stream(self, name):
        kind, start, size = self.entries[name]
        if kind == 2 and size < self.mini_cutoff:
            raw = self._chain(start, self.minifat, lambda n: self.mini_stream[n * self.msize:(n + 1) * self.msize])
        else:
            raw = self._chain(start)
        return raw[:size]


def _word_ansi(raw):
    """Word 的压缩片段用单字节存字符（基本是 Windows-1252）。"""
    return raw.decode('cp1252', 'replace')


def _doc_clean(text):
    """Word 文字流里的控制符：字段代码丢掉、留结果；图片占位成一行说明；换行、分页当段落分隔。
    返回 (文字, 每个输出字符原来在第几个 CP 的列表)：清理会增删字符，之后查段落属性要按原 CP 查。"""
    out, origin = [], []
    field = 0  # 0 不在字段里；1 在字段代码里（0x13 到 0x14 之间）；2 在字段结果里
    for cp, ch in enumerate(text):
        o = ord(ch)
        emitted = None
        if o == 0x13:
            field = 1
        elif o == 0x14:
            if field == 1:
                field = 2
        elif o == 0x15:
            field = 0
        elif field == 1:
            pass
        elif o == 1:
            emitted = '[图片]'
        elif o == 0x0B:
            emitted = '\n'
        elif o in (0x0C, 0x0E, 0x0F):
            emitted = '\r'
        elif o == 0x1E:
            emitted = '-'
        elif o == 0xA0:
            emitted = ' '
        elif o >= 0x20 or o in (0x07, 0x0D):
            emitted = ch
        if emitted is not None:
            out.append(emitted)
            origin.extend([cp] * len(emitted))
    return ''.join(out), origin


def _doc_para_flags(wd, table):
    """段落属性里和表格有关的两位（fInTable、fTtp），按段落起点的 FC 存。
    从 PlcfBtePapx 找到每一页段落属性（FKP），逐个解析 sprm。解析不了就返回空表（调用方退回按文字猜）。"""
    flags = {}
    try:
        fc_plcf, lcb_plcf = struct.unpack_from('<II', wd, 0x102)
        plc = table[fc_plcf:fc_plcf + lcb_plcf]
        n = (len(plc) - 4) // 8
        if n <= 0:
            return flags
        pages = struct.unpack_from('<%dI' % n, plc, 4 * (n + 1))
        for pn in pages:
            fkp = wd[pn * 512:(pn + 1) * 512]
            if len(fkp) < 512:
                continue
            # 段落属性页：FC 数组从页首开始，每个段落一个 13 字节的 BX，段数写在页的最后一字节
            crun = fkp[511]
            if not crun or 4 * (crun + 1) + crun * 13 > 511:
                continue
            fcs = struct.unpack_from('<%dI' % (crun + 1), fkp, 0)
            bxp_base = 4 * (crun + 1)
            for i in range(crun):
                off = fkp[bxp_base + i * 13]
                if not off:
                    continue
                p = off * 2
                if p + 3 > 512:
                    continue
                cb = fkp[p]
                q = p + 1
                if cb == 0:
                    cb = fkp[q]
                    q += 1
                    end = q + 2 * cb
                else:
                    end = p + 2 * cb
                end = min(end, 512)
                r = q + 2  # 跳过 istd
                in_table = ttp = 0
                while r + 2 <= end:
                    sprm, = struct.unpack_from('<H', fkp, r)
                    r += 2
                    spra = sprm >> 13
                    if spra in (0, 1):
                        size = 1
                    elif spra in (2, 4, 5):
                        size = 2
                    elif spra == 3:
                        size = 4
                    elif spra == 7:
                        size = 3
                    else:
                        break  # 变长操作数：长度要看具体 sprm，后面的不解析了
                    if r + size > end:
                        break
                    if sprm == 0x2416:
                        in_table = fkp[r]
                    elif sprm == 0x2417:
                        ttp = fkp[r]
                    r += size
                flags[fcs[i]] = (bool(in_table), bool(ttp))
    except Exception:
        return {}
    return flags


def _doc_blocks(text, para_flags=None):
    """Word 正文文字流 → [('p', 段落) | ('table', 行的列表)]。
    段落以 \r 结尾；表格单元格的结尾是 \x07，一行的结尾是紧跟在最后一个单元格后面的另一个 \x07。
    有段落属性（para_flags(cp)：(在表里, 行尾)）时按它定边界；没有就按文字猜：空的那个 \x07 紧跟着正文或结尾的是行尾。"""
    flags_at = para_flags or (lambda cp: None)
    known = para_flags is not None
    blocks, pending, para = [], [], []
    table = row = None
    pos_start = 0

    def cell_text():
        t = ' '.join(x.strip() for x in ''.join(para).split('\n') if x.strip())
        para.clear()
        return t

    def open_table():
        nonlocal table, row
        if table is None:
            table, row = [], []
            blocks.extend(('p', t) for t in pending)
            pending.clear()

    def close_table():
        nonlocal table, row
        if row:
            table.append(row)
        if table:
            blocks.append(('table', table))
        table = row = None

    for i, ch in enumerate(text):
        if ch == '\r':
            in_table, _ttp = flags_at(pos_start) or (None, None)
            # 表格后面的普通段落：表格结束。没有段落属性时靠猜：行尾标记（）之后紧跟段落标记，说明表格已经完了
            if table is not None and (in_table is False or (in_table is None and not row)):
                close_table()
            if table is not None or in_table:
                para.append('\n')  # 表格单元格里的分段
            else:
                t = ''.join(para).strip()
                para.clear()
                if t:
                    pending.append(t)
            pos_start = i + 1
        elif ch == '\x07':
            open_table()
            t = cell_text()
            row.append(t)
            in_table, ttp = flags_at(pos_start) or (None, None)
            guess_end = not known and not t and i + 1 < len(text) and text[i + 1] != '\x07'
            if ttp or guess_end:
                if not t:  # 行尾标记本身是个空段落，不算单元格
                    row.pop()
                if row or table:
                    table.append(row)
                row = []
            pos_start = i + 1
        else:
            para.append(ch)
    tail = ''.join(para).strip()
    if table is not None:
        if tail:
            row.append(tail)
        close_table()
    elif tail:
        pending.append(tail)
    blocks.extend(('p', t) for t in pending)
    return blocks


def read_doc_binary(path, options=None):
    """老版 Word（Word 97～2003 的 .doc）：简化读取——正文、表格、页眉页脚、脚注里的文字。读不了返回 None。"""
    with open(path, 'rb') as f:
        data = f.read()
    cfb = _Cfb(data)
    wd = cfb.stream('WordDocument')
    if len(wd) < 0x1AA or wd[:2] != b'\xec\xa5':
        return None
    n_fib, = struct.unpack_from('<H', wd, 2)
    flags, = struct.unpack_from('<H', wd, 10)
    if flags & 0x0100:
        raise ValueError('这个老版 Word 文件加了密码，读不了。有密码的话先在办公软件里去掉密码或另存为 .docx。')
    if n_fib < 193:
        return None  # Word 6 / 95 的更老结构，不在这里解析
    table = cfb.stream('1Table' if flags & 0x0200 else '0Table')
    ccp = struct.unpack_from('<8I', wd, 0x4C)  # 正文、脚注、页眉页脚、宏、批注、尾注、文本框、页眉里的文本框
    fc_clx, lcb_clx = struct.unpack_from('<II', wd, 0x1A2)
    clx = table[fc_clx:fc_clx + lcb_clx]
    pos = 0
    while pos + 3 <= len(clx) and clx[pos] == 1:  # Prc（修订用过的属性）跳过
        pos += 3 + struct.unpack_from('<H', clx, pos + 1)[0]
    if pos + 5 > len(clx) or clx[pos] != 2:
        return None
    lcb, = struct.unpack_from('<I', clx, pos + 1)
    plc = clx[pos + 5:pos + 5 + lcb]
    n = (len(plc) - 4) // 12
    if n <= 0:
        return None
    cps = struct.unpack_from('<%dI' % (n + 1), plc, 0)
    pieces = []
    for i in range(n):
        fc, = struct.unpack_from('<I', plc, 4 * (n + 1) + 8 * i + 2)
        pieces.append((cps[i], cps[i + 1], fc))

    def fc_of(cp):
        for a, b, fc in pieces:
            if a <= cp < b:
                return (fc & 0x3FFFFFFF) // 2 + (cp - a) if fc & 0x40000000 else fc + 2 * (cp - a)
        return None

    def text_between(lo, hi):
        out = []
        for a, b, fc in pieces:
            if b <= lo or a >= hi:
                continue
            s_, e_ = max(a, lo), min(b, hi)
            if fc & 0x40000000:
                start = (fc & 0x3FFFFFFF) // 2
                out.append(_word_ansi(wd[start + (s_ - a):start + (e_ - a)]))
            else:
                out.append(wd[fc + 2 * (s_ - a):fc + 2 * (e_ - a)].decode('utf-16-le', 'replace'))
        return ''.join(out)

    para_flags = _doc_para_flags(wd, table)
    flags_at = (lambda cp: para_flags.get(fc_of(cp))) if para_flags else None
    main, origin = _doc_clean(text_between(0, ccp[0]))
    if flags_at is not None:
        flags_at = (lambda i: para_flags.get(fc_of(origin[i])) if i < len(origin) else None)
    blocks = _doc_blocks(main, flags_at)
    paras = sum(1 for k, _ in blocks if k == 'p')
    tables = [v for k, v in blocks if k == 'table']
    if paras == 0 and not any(any(any(c for c in r) for r in t) for t in tables):
        return None
    parts = []
    for kind, v in blocks:
        if kind == 'p':
            parts.append(v)
        elif any(any(c for c in r) for r in v):
            parts.append(md_table([r or [''] for r in v]))
    extras = []
    off = ccp[0]
    for label, count in (('脚注', ccp[1]), ('页眉页脚', ccp[2]), ('批注', ccp[4]), ('尾注', ccp[5])):
        if count:
            lines = [t.strip() for t in re.split(r'[\r\n]+', _doc_clean(text_between(off, off + count))[0]) if t.strip()]
            if lines:
                extras.append('### %s\n\n%s' % (label, '\n'.join('- ' + t for t in lines)))
        off += count
    meta = {'legacy': '.doc', 'nonEmptyParagraphs': paras, 'tables': len(tables), 'images': main.count('[图片]'),
            'simpleParse': True}
    return {'kind': 'docx', 'markdown': '\n\n'.join(parts), 'meta': meta, 'extras': extras,
            'notes': ['这是老版 Word 格式（.doc），按简化方式读取：正文、表格、页眉页脚和脚注里的文字读出来了；标题层级、列表编号、批注的锚点和版式读不出。要完整版式请在办公软件里另存为 .docx 再读。']}


# ─── PowerPoint 97～2003 ────────────────────────────────────────────────────

_PPT_TEXT_ATOMS = {0x0FA0: 'utf-16-le', 0x0FC3: 'utf-32-le'}  # TextCharsAtom / TextCStringAtom
_PPT_TEXT_BYTES = 0x0FA8  # TextBytesAtom：单字节，按文件的语言编码


def _ppt_walk(buf, start, length):
    """递归走过记录树：容器（ver = 0xF）往下走，文字块按出现的顺序交出来。8 字节头：ver/instance、类型、长度。"""
    pos, end = start, start + length
    while pos + 8 <= end:
        vi, rtype, rlen = struct.unpack_from('<HHI', buf, pos)
        body = buf[pos + 8:pos + 8 + rlen]
        if pos + 8 + rlen > end:
            break
        if rtype in _PPT_TEXT_ATOMS:
            yield body.decode(_PPT_TEXT_ATOMS[rtype], 'replace')
        elif rtype == _PPT_TEXT_BYTES:
            yield decode_bytes(body)[0]
        elif vi & 0xF == 0xF:
            yield from _ppt_walk(buf, pos + 8, rlen)
        pos += 8 + rlen


def read_ppt_binary(path, options=None):
    """老版 PowerPoint（.ppt）：简化读取——按持久目录找到每一页，按顺序读出页里的文字块和备注。读不了返回 None。"""
    with open(path, 'rb') as f:
        data = f.read()
    doc = _Cfb(data).stream('PowerPoint Document')
    directory, doc_record = {}, None
    pos = 0
    while pos + 8 <= len(doc):
        vi, rtype, rlen = struct.unpack_from('<HHI', doc, pos)
        if pos + 8 + rlen > len(doc):
            break
        body = (pos + 8, rlen)
        if rtype == 0x1772:  # PersistPtrIncrementalBlock
            body_end = pos + 8 + rlen
            q = pos + 8
            while q + 8 <= body_end:
                a, b = struct.unpack_from('<II', doc, q)
                count = b & 0xF  # 规范写法：persistId（4 字节）+ 低 4 位是个数
                head = 8
                if count == 0 or q + 8 + 4 * count > body_end:
                    count, head = a >> 20, 4  # 办公软件的写法：个数在高 12 位、persistId 在低 20 位，后面直接是偏移
                if count == 0 or q + head + 4 * count > body_end:
                    break
                for k in range(count):
                    directory[(a & 0xFFFFF if head == 4 else a) + k], = struct.unpack_from('<I', doc, q + head + 4 * k)
                q += head + 4 * count
        elif rtype == 0x03E8:  # DocumentContainer
            doc_record = body
        pos += 8 + rlen
    if doc_record is None:
        return None
    lists = []
    q, length = doc_record
    end = q + length
    while q + 8 <= end:
        vi, rtype, rlen = struct.unpack_from('<HHI', doc, q)
        if q + 8 + rlen > end:
            break
        if rtype == 0x0FF0:  # SlideListWithText：里面每个 SlidePersistAtom 点名一页
            ids = []
            r = q + 8
            while r + 8 <= q + 8 + rlen:
                vi2, t2, l2 = struct.unpack_from('<HHI', doc, r)
                if t2 == 0x03F3 and l2 >= 4:
                    ids.append(struct.unpack_from('<I', doc, r + 8)[0])
                r += 8 + l2
            lists.append(ids)
        q += 8 + rlen

    def container_texts(pid, want_type, skip_slide_number=False):
        off = directory.get(pid)
        if off is None or off + 8 > len(doc):
            return None
        vi, rtype, rlen = struct.unpack_from('<HHI', doc, off)
        if rtype != want_type:
            return None
        texts = []
        for t in _ppt_walk(doc, off + 8, rlen):
            for line in re.split(r'[\r\x0b\x0c]', t.replace('\x00', '')):
                line = line.strip()
                if line and not (skip_slide_number and line.isdigit()):
                    texts.append(line)
        return texts

    def record_type(pid):
        off = directory.get(pid)
        return struct.unpack_from('<H', doc, off + 2)[0] if off is not None and off + 8 <= len(doc) else None

    slide_ids, notes_ids = [], []
    for ids in lists:  # 清单的顺序不固定（规范是页在最前，办公软件导出的是母版在最前）：按目标容器的类型分
        kinds = [record_type(pid) for pid in ids]
        if kinds and kinds[0] == 0x03EE:
            slide_ids = ids
        elif kinds and kinds[0] == 0x03F0:
            notes_ids = ids
    slides = [(pid, container_texts(pid, 0x03EE)) for pid in slide_ids]
    slides = [(pid, t) for pid, t in slides if t is not None]
    if not slides:
        return None
    notes = []
    for pid in notes_ids:
        t = container_texts(pid, 0x03F0, skip_slide_number=True)
        notes.append(' '.join(t) if t else '')
    parts, chars = [], 0
    for n, (pid, texts) in enumerate(slides, 1):
        title = texts[0] if texts else ''
        body = '\n'.join('- ' + t.replace('\n', ' ') for t in texts[1:]) if len(texts) > 1 else ''
        note = notes[n - 1] if n <= len(notes) else ''
        chars += sum(len(t) for t in texts) + len(note)
        parts.append('## 第 %d 页%s\n\n%s' % (n, '：' + title if title else '', body or '（这一页没有文字）')
                     + ('\n\n备注：' + note if note else ''))
    if chars == 0:
        return None
    meta = {'legacy': '.ppt', 'slides': len(slides), 'simpleParse': True}
    return {'kind': 'pptx', 'markdown': '\n\n'.join(parts), 'meta': meta,
            'notes': ['这是老版 PowerPoint 格式（.ppt），按简化方式读取：每页的文字块和备注按顺序读出来了；版式、表格的行列结构读不出。要完整版式请在办公软件里另存为 .pptx 再读。']}


# ─── 老版 Office（.doc / .xls / .ppt）：找得到办公软件就转成新格式再读，找不到如实说 ───────────────────────
#
# 老格式是一整块二进制（OLE 复合文档），不是 zip 加 XML，标准库和常用的文档库都打不开。
# 能做的是借助本机的办公软件（LibreOffice 这类带无头转换的）转成 .docx / .xlsx / .pptx，再按新格式解析。
# 和 PDF 解析库一样是可选项：路径由平台探测后用 CORAL_SOFFICE_PATH 传进来。

LEGACY_TARGET = {'.doc': 'docx', '.xls': 'xlsx', '.ppt': 'pptx'}
LEGACY_LABEL = {'docx': 'Word', 'xlsx': 'Excel', 'pptx': 'PowerPoint'}


def _cfb_header_ok(data):
    """老版 Office 文件（OLE 复合文档）的文件头合不合规：光有 8 字节签名不算，后面的结构字段也得对得上
    （MS-CFB：字节序 0xFFFE、扇区大小 512 或 4096、FAT 扇区数不为 0）。不然办公软件会把它当纯文本"转"出一堆乱字。"""
    if len(data) < 512 or data[:8] != bytes.fromhex('d0cf11e0a1b11ae1'):
        return False
    try:
        byte_order, sector_shift, mini_shift = struct.unpack_from('<HHH', data, 28)
        num_fat, first_dir = struct.unpack_from('<II', data, 44)
        return byte_order == 0xFFFE and sector_shift in (9, 12) and mini_shift == 6 and num_fat > 0 and first_dir != 0xFFFFFFFF
    except struct.error:
        return False


def _looks_like_binary_garbage(text):
    """一段"文字"是不是把二进制硬当文本显示出来的样子（ÐÏ#à¡± 这种）：这类字符占到四成以上就算。"""
    sample = text[:2000]
    if not sample.strip():
        return False
    odd = sum(1 for ch in sample if (ord(ch) < 32 and ch not in '\t\n\r') or 0x7F <= ord(ch) <= 0xBF or ch == '#')
    return odd / len(sample) > 0.4


def read_legacy(path, options=None):
    options = options or {}
    ext = os.path.splitext(path)[1].lower()
    target = LEGACY_TARGET.get(ext)
    if not target:
        return {'kind': 'ole', 'markdown': '', 'meta': {}, 'notes': [
            '这是老版的二进制文档格式（%s），不知道该转成什么，读不了。请在办公软件里另存为新格式后再读。' % ext]}
    exe = (os.environ.get('CORAL_SOFFICE_PATH') or '').strip()
    try:
        with open(path, 'rb') as f:
            head = f.read(512)
    except OSError:
        head = b''
    if not _cfb_header_ok(head):
        return {'kind': 'ole', 'markdown': '', 'meta': {'legacy': ext}, 'notes': [
            '文件头说是老版 %s 文档（%s），但不是有效的老版 Office 文件：可能已损坏，或者只是改了扩展名的别的文件。读不了。' % (LEGACY_LABEL[target], ext)]}
    fallback_note = ''
    if ext in ('.doc', '.ppt'):
        # 先用自带的简化解析（标准库，不靠办公软件）；读不出内容、而本机又有办公软件时再转换一次
        simple = None
        simple_error = None
        try:
            simple = read_doc_binary(path, options) if ext == '.doc' else read_ppt_binary(path, options)
        except ValueError as e:
            if '密码' in str(e):
                return {'kind': 'ole', 'markdown': '', 'meta': {'legacy': ext}, 'notes': [str(e)]}
            simple_error = str(e)
        except Exception as e:
            simple_error = str(e)
        if simple is not None:
            return simple
        fallback_note = '自带的简化解析没读出内容' + ('（%s）' % simple_error[:120] if simple_error else '') + '。'
    if ext == '.xls':
        # .xls 不用办公软件：随仓库带的 xlrd 直接读
        res = read_xls(path, options)
        if res is not None:
            res['notes'] = ['这是老版 Excel 格式（.xls）：读到的是单元格的值，公式的原文读不出来。'] + res.get('notes', [])
            return res
    if not exe or not os.path.exists(exe):
        extra = [fallback_note] if ext in ('.doc', '.ppt') else []
        return {'kind': 'ole', 'markdown': '', 'meta': {'legacy': ext}, 'notes': extra + [
            '这是老版 %s 文档（%s），本机没找到能转换它的办公软件，读不了。' % (LEGACY_LABEL[target], ext),
            '两个办法：装上办公软件后 file_read 会自动转成新格式再读（coral doctor 里看得到找没找到）；或者先在办公软件里另存为 .%s 再读。' % target]}
    import subprocess
    import tempfile
    outdir = tempfile.mkdtemp(prefix='coral-convert-')
    try:
        # 每次用自己的配置目录：无头模式下的办公软件同一时刻只允许一个实例共用配置，并发转换会互相挡
        profile = os.path.join(outdir, 'profile')
        os.makedirs(profile, exist_ok=True)
        cmd = [exe, '--headless', '--norestore', '--nolockcheck',
               '-env:UserInstallation=' + Path(profile).as_uri(), '--convert-to', target, '--outdir', outdir, path]
        try:
            r = subprocess.run(cmd, capture_output=True, timeout=60)
        except subprocess.TimeoutExpired:
            return {'kind': 'ole', 'markdown': '', 'meta': {'legacy': ext}, 'notes': ['办公软件转换超时（1 分钟），没读成。可以在办公软件里手动另存为 .%s 后再读。' % target]}
        converted = os.path.join(outdir, os.path.splitext(os.path.basename(path))[0] + '.' + target)
        if not os.path.exists(converted):
            return {'kind': 'ole', 'markdown': '', 'meta': {'legacy': ext}, 'notes': [
                '办公软件没能把这个老版 %s 文档转成新格式（文件可能已损坏，或受密码保护）。' % LEGACY_LABEL[target]]}
        res = read_any(converted, options)
        # 办公软件对打不开的文件也会"转"出一个空文档、退出码还是 0：得看转出来的东西里有没有内容
        meta = res.get('meta') or {}
        if target == 'docx':
            has_content = (meta.get('nonEmptyParagraphs') or 0) > 0 or (meta.get('tables') or 0) > 0 or bool(meta.get('images'))
        elif target == 'xlsx':
            has_content = any((s.get('rows') or 0) > 0 for s in (meta.get('sheets') or []))
        else:
            has_content = (meta.get('slides') or 0) > 0 and bool((res.get('markdown') or '').strip())
        if not has_content or _looks_like_binary_garbage(res.get('markdown') or ''):
            why = '办公软件没能从这个老版 %s 文档里读出任何内容' if not has_content else '办公软件把它转成了一堆乱码'
            return {'kind': 'ole', 'markdown': '', 'meta': {'legacy': ext}, 'notes': [
                '%s：文件可能是空的、已损坏，或者扩展名不对（不是真的 %s）。' % (why, ext)]}
        res['notes'] = ['这是老版 %s 格式（%s），已用办公软件转成 .%s 后读取。' % (LEGACY_LABEL[target], ext, target)] + res.get('notes', [])
        res['meta'] = dict(res.get('meta') or {}, legacy=ext, convertedTo=target)
        return res
    finally:
        import shutil
        shutil.rmtree(outdir, ignore_errors=True)


def read_any(path, options):
    options = options or {}
    ext = os.path.splitext(path)[1].lower()
    with open(path, 'rb') as f:
        head = f.read(8192)
    kind = sniff_kind(path, head)
    notes = []
    if ext in ('.docx', '.docm', '.xlsx', '.xlsm', '.pptx', '.pptm', '.zip', '.pdf') and kind == 'text':
        notes.append('扩展名是 %s，但内容不是这种文件（多半是改了扩展名的文本）。按文本读出：' % ext)
    if kind in ('docx', 'xlsx', 'pptx', 'zip'):
        try:
            z = zipfile.ZipFile(path)
        except zipfile.BadZipFile:
            return {'kind': kind, 'markdown': '', 'meta': {}, 'notes': ['文件不是有效的 zip 结构（可能已损坏，或扩展名不对）。']}
        with z:
            if kind in ('docx', 'xlsx', 'pptx') and options.get('entry'):
                # Word / Excel / PPT 本身就是 zip：带 entry 时不按文档解析，给它看那个原始部件（模型排查格式问题时要看 xl/styles.xml 这类东西）
                res = read_zip(z, path, options)
                res['notes'] = ['这次看的是 %s 里的原始部件，不是解析后的内容；不带 entry 再读一次才是表格 / 正文。' % os.path.basename(path)] + res.get('notes', [])
            elif kind == 'docx':
                res = read_docx(z, path)
            elif kind == 'xlsx':
                res = read_xlsx(z, path, options)
            elif kind == 'pptx':
                res = read_pptx(z, path)
            else:
                res = read_zip(z, path, options)
    elif kind == 'pdf':
        res = read_pdf(path, options)
    elif kind == 'image':
        res = read_image(path, head)
    elif kind == 'ole':
        res = read_legacy(path, options)
    elif kind == 'binary':
        res = {'kind': 'binary', 'markdown': '', 'meta': {'bytes': os.path.getsize(path)}, 'notes': ['二进制文件，当前版本不解析。']}
    else:
        res = read_text(path, ext, options)
    res.setdefault('notes', [])
    res['notes'] = notes + res['notes']
    return res


# ═════════════════════════════════════════════════════════════════════════
#  写入：Markdown → .docx
# ═════════════════════════════════════════════════════════════════════════

INLINE_RE = re.compile(
    r'(?P<code>`+)(?P<cbody>.*?)(?P=code)'
    r'|!\[(?P<ialt>[^\]]*)\]\((?P<isrc>[^)\s]+)(?:\s+"[^"]*")?\)'
    r'|\[(?P<ltext>[^\]]*)\]\((?P<lurl>[^)\s]+)(?:\s+"[^"]*")?\)'
    r'|\*\*(?P<bold>.+?)\*\*'
    r'|__(?P<bold2>.+?)__'
    r'|(?<![\w*\\])\*(?!\s)(?P<ital>[^*\n]+?)(?<!\s)\*(?![\w*])'
    r'|~~(?P<strike>.+?)~~'
    r'|(?<![\w_\\])_(?!\s)(?P<ital2>[^_\n]+?)(?<!\s)_(?![\w_])'
    r'|\\(?P<esc>[\\`*_{}\[\]()#+\-.!|~<>])',
    re.S)


def parse_inline(text, depth=0):
    """Markdown 行内语法 → 记号列表：('text'|'code'|'br', s) / ('bold'|'italic'|'strike', [tokens]) / ('link', [tokens], url) / ('image', alt, src)"""
    tokens = []
    pos = 0
    for m in INLINE_RE.finditer(text):
        if m.start() > pos:
            tokens.append(('text', text[pos:m.start()]))
        if m.group('code') is not None:
            tokens.append(('code', m.group('cbody')))
        elif m.group('isrc') is not None:
            tokens.append(('image', m.group('ialt'), m.group('isrc')))
        elif m.group('lurl') is not None:
            inner = parse_inline(m.group('ltext'), depth + 1) if depth < 3 else [('text', m.group('ltext'))]
            tokens.append(('link', inner, m.group('lurl')))
        elif m.group('bold') is not None or m.group('bold2') is not None:
            inner = m.group('bold') if m.group('bold') is not None else m.group('bold2')
            tokens.append(('bold', parse_inline(inner, depth + 1) if depth < 3 else [('text', inner)]))
        elif m.group('ital') is not None or m.group('ital2') is not None:
            inner = m.group('ital') if m.group('ital') is not None else m.group('ital2')
            tokens.append(('italic', parse_inline(inner, depth + 1) if depth < 3 else [('text', inner)]))
        elif m.group('strike') is not None:
            tokens.append(('strike', parse_inline(m.group('strike'), depth + 1) if depth < 3 else [('text', m.group('strike'))]))
        elif m.group('esc') is not None:
            tokens.append(('text', m.group('esc')))
        pos = m.end()
    if pos < len(text):
        tokens.append(('text', text[pos:]))
    out = []
    for tok in tokens:
        if tok[0] == 'text' and '\n' in tok[1]:
            for i, piece in enumerate(tok[1].split('\n')):
                if i:
                    out.append(('br', ''))
                if piece:
                    out.append(('text', piece))
        else:
            out.append(tok)
    return out


SEP_ROW_RE = re.compile(r'^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$')
LIST_RE = re.compile(r'^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$')
HR_RE = re.compile(r'^\s{0,3}([-*_])(\s*\1){2,}\s*$')
FENCE_RE = re.compile(r'^(\s*)(```+|~~~+)\s*([\w+-]*)\s*$')
HEADING_RE = re.compile(r'^(#{1,6})\s+(.*?)\s*#*\s*$')
IMAGE_RE = re.compile(r'^\s*!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)\s*$')


def _split_row(line):
    s = line.strip()
    if s.startswith('|'):
        s = s[1:]
    if s.endswith('|') and not s.endswith('\\|'):
        s = s[:-1]
    cells = re.split(r'(?<!\\)\|', s)
    return [c.strip().replace('\\|', '|') for c in cells]


def _alignments(line):
    out = []
    for c in _split_row(line):
        c = c.strip()
        left = c.startswith(':')
        right = c.endswith(':')
        out.append('center' if left and right else 'right' if right else 'left')
    return out


def parse_markdown(text):
    lines = text.replace('\r\n', '\n').replace('\r', '\n').split('\n')
    blocks = []
    i, n = 0, len(lines)
    list_counter = 0
    while i < n:
        raw = lines[i]
        if not raw.strip():
            i += 1
            continue
        m = FENCE_RE.match(raw)
        if m:
            fence, indent, lang = m.group(2), len(m.group(1)), m.group(3)
            close = re.compile(r'^\s*' + re.escape(fence[0]) + '{%d,}\s*$' % len(fence))
            j = i + 1
            code_lines = []
            while j < n and not close.match(lines[j]):
                code_lines.append(lines[j][indent:] if lines[j][:indent].strip() == '' else lines[j])
                j += 1
            blocks.append({'type': 'code', 'lang': lang, 'lines': code_lines})
            i = j + 1
            continue
        m = HEADING_RE.match(raw)
        if m:
            blocks.append({'type': 'heading', 'level': len(m.group(1)), 'inl': parse_inline(m.group(2))})
            i += 1
            continue
        if HR_RE.match(raw):
            blocks.append({'type': 'hr'})
            i += 1
            continue
        m = IMAGE_RE.match(raw)
        if m:
            blocks.append({'type': 'image', 'alt': m.group(1), 'src': m.group(2)})
            i += 1
            continue
        if raw.lstrip().startswith('>'):
            paras = []
            buf = []
            while i < n and lines[i].strip() and (lines[i].lstrip().startswith('>') or (
                    buf and not HEADING_RE.match(lines[i]) and not FENCE_RE.match(lines[i]) and not LIST_RE.match(lines[i]))):
                s = lines[i].lstrip()[1:]
                if s.startswith(' '):
                    s = s[1:]
                if s.strip():
                    buf.append(s.strip())
                else:
                    if buf:
                        paras.append(' '.join(buf))
                        buf = []
                i += 1
            if buf:
                paras.append(' '.join(buf))
            blocks.append({'type': 'quote', 'paras': [parse_inline(p) for p in paras]})
            continue
        if '|' in raw and i + 1 < n and '|' in lines[i + 1] and SEP_ROW_RE.match(lines[i + 1]):
            align = _alignments(lines[i + 1])

            def cell_tokens(text):
                return parse_inline(re.sub(r'<br\s*/?>', '\n', text, flags=re.I))
            rows = [[cell_tokens(c) for c in _split_row(raw)]]
            j = i + 2
            while j < n and lines[j].strip() and '|' in lines[j]:
                rows.append([cell_tokens(c) for c in _split_row(lines[j])])
                j += 1
            blocks.append({'type': 'table', 'align': align, 'rows': rows})
            i = j
            continue
        m = LIST_RE.match(raw)
        if m:
            items = []
            while i < n:
                lm = LIST_RE.match(lines[i])
                if lm:
                    indent = len(lm.group(1).replace('\t', '    '))
                    ordered = lm.group(2)[0].isdigit()
                    number = int(re.match(r'\d+', lm.group(2)).group(0)) if ordered else None
                    body = lm.group(3)
                    task = re.match(r'^\[( |x|X)\]\s+(.*)$', body)
                    prefix = ''
                    if task:
                        prefix = '☑ ' if task.group(1).lower() == 'x' else '☐ '
                        body = task.group(2)
                    items.append({'level': min(4, indent // 2), 'ordered': ordered, 'number': number,
                                  'prefix': prefix, 'text': body})
                    i += 1
                elif not lines[i].strip():
                    break
                elif items and (len(lines[i]) - len(lines[i].lstrip())) >= 2 and not HEADING_RE.match(lines[i]) \
                        and not FENCE_RE.match(lines[i]):
                    items[-1]['text'] += ' ' + lines[i].strip()
                    i += 1
                else:
                    break
            list_counter += 1
            for it in items:
                it['inl'] = parse_inline(it['text'])
            blocks.append({'type': 'list', 'id': list_counter, 'items': items})
            continue
        # 普通段落：一行就是一段；行尾两个空格或反斜杠表示和下一行同一段、中间换行
        text_line = raw.strip()
        if (raw.endswith('  ') or raw.rstrip().endswith('\\')) and i + 1 < n and lines[i + 1].strip():
            text_line = re.sub(r'(\s*\\|\s+)$', '', text_line) + '\n' + lines[i + 1].strip()
            i += 1
        blocks.append({'type': 'para', 'inl': parse_inline(text_line)})
        i += 1
    return blocks


# ─── Word 的模板与样式覆盖 ─────────────────────────────────────────────────
#
# 同一份 Markdown 可以按几种固定版式出（模板），再用 styles 逐项覆盖。
# 公文那一套对齐仓库里公文生成脚本用的数值：页边距上 37 / 下 35 / 左 28 / 右 26 毫米，标题二号小标宋居中，
# 正文三号仿宋、固定 28 磅行距、首行缩进两字，页码"— X —"单页靠右双页靠左。

def _twips_mm(mm):
    return int(round(mm * 56.6929))


def _twips_cm(cm):
    return int(round(cm * 566.929))


_NO_INDENT = '<w:ind w:firstLineChars="0" w:firstLine="0"/>'  # 关掉从正文继承来的首行缩进（表格、图片、列表这些不要缩进）

_DEFAULT_HEADING_SIZES = {1: 18, 2: 15, 3: 14, 4: 12, 5: 12, 6: 12}
DOCX_TEMPLATES = {
    'default': {
        'font': '宋体', 'ascii': 'Calibri', 'size': 12, 'line': 360, 'lineRule': 'auto', 'after': 120,
        'firstLineChars': 0,
        'headingFonts': {lvl: '黑体' for lvl in range(1, 7)},
        'headingAscii': {lvl: 'Calibri Light' if lvl <= 3 else 'Calibri' for lvl in range(1, 7)},
        'headingItalic': 5, 'headingSizes': dict(_DEFAULT_HEADING_SIZES), 'headingBoldLevels': set(range(1, 7)),
        'headingIndentChars': 0,  # 二级及以下的标题要不要像正文一样首行缩进（公文要，默认不要）
        'titleAlign': 'left',
        'margins': {'top': 1440, 'right': 1440, 'bottom': 1440, 'left': 1440},
        'pageNumbers': True, 'pageNumberStyle': 'x-of-y', 'header': '', 'addresseeFlush': False,
    },
}
DOCX_TEMPLATES['report'] = dict(
    DOCX_TEMPLATES['default'], firstLineChars=2, titleAlign='center',
    headingSizes={1: 22, 2: 16, 3: 14, 4: 12, 5: 12, 6: 12}, header='(标题)')
DOCX_TEMPLATES['official'] = dict(
    DOCX_TEMPLATES['default'], font='仿宋_GB2312', ascii='Times New Roman', size=16, line=560, lineRule='exact', after=0,
    firstLineChars=2,
    headingFonts={1: '方正小标宋简体', 2: '黑体', 3: '楷体_GB2312', 4: '仿宋_GB2312', 5: '仿宋_GB2312', 6: '仿宋_GB2312'},
    headingAscii={lvl: 'Times New Roman' for lvl in range(1, 7)},
    headingItalic=None, headingSizes={1: 22, 2: 16, 3: 16, 4: 16, 5: 16, 6: 16}, headingBoldLevels={4, 5, 6},
    headingIndentChars=2,
    titleAlign='center',
    margins={'top': _twips_mm(37), 'right': _twips_mm(26), 'bottom': _twips_mm(35), 'left': _twips_mm(28)},
    pageNumberStyle='dash', addresseeFlush=True)
DOCX_TEMPLATE_LABELS = {'default': '默认：宋体小四、1.5 倍行距、黑体标题、页脚"第 X 页 / 共 Y 页"',
                        'report': '报告：标题居中、正文首行缩进两字、页眉写文档标题',
                        'official': '公文：对齐国标版式（小标宋二号标题、仿宋三号正文、28 磅行距、单双面页码）'}
DOCX_STYLE_KEYS = ('font', 'asciiFont', 'size', 'lineSpacing', 'spaceAfter', 'firstLineIndent', 'headingFont', 'headingSize',
                   'headingBold', 'titleAlign', 'margins', 'pageNumbers', 'header')


def _style_number(name, value, lo, hi, convert):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError('styles.%s 要是数字（%s～%s）。' % (name, lo, hi))
    if not (lo <= float(value) <= hi):
        raise ValueError('styles.%s = %s 超出范围（%s～%s）。' % (name, value, lo, hi))
    return convert(float(value))


def _style_text(name, value, limit, allow_empty=False):
    if not isinstance(value, str) or (not value.strip() and not allow_empty):
        raise ValueError('styles.%s 要是%s文字。' % (name, '' if allow_empty else '非空'))
    if len(value) > limit:
        raise ValueError('styles.%s 太长（最多 %d 字）。' % (name, limit))
    return value.strip()


def _style_bool(name, value):
    if not isinstance(value, bool):
        raise ValueError('styles.%s 要是 true 或 false。' % name)
    return value


def resolve_docx_style(template, styles):
    """模板名 + 覆盖项 → 一份完整的样式参数，连同实际用的模板名一起返回。
    不认识的模板、不认识的键、超出范围的值都报 ValueError，话里说清能填什么。"""
    template = (template or 'default') if template in (None, '') else template
    if template not in DOCX_TEMPLATES:
        raise ValueError('没有叫 %r 的模板。能用的：%s。' % (template, '；'.join('%s（%s）' % (k, v) for k, v in DOCX_TEMPLATE_LABELS.items())))
    st = dict(DOCX_TEMPLATES[template])
    st['margins'] = dict(st['margins'])
    if styles in (None, ''):
        return st, template
    if not isinstance(styles, dict):
        raise ValueError('styles 要是一个对象（JSON），可选的键：%s。' % '、'.join(DOCX_STYLE_KEYS))
    for key, value in styles.items():
        if key not in DOCX_STYLE_KEYS:
            raise ValueError('styles 里不认识 %r。能改的有：%s。' % (key, '、'.join(DOCX_STYLE_KEYS)))
        if key == 'margins':
            if not isinstance(value, dict):
                raise ValueError('styles.margins 要是一个对象：{top, right, bottom, left}，单位厘米，各 1～6。')
            for side, v in value.items():
                if side not in ('top', 'right', 'bottom', 'left'):
                    raise ValueError('styles.margins 里不认识 %r（只认 top / right / bottom / left，单位厘米，各 1～6）。' % side)
                st['margins'][side] = _style_number('margins.' + side, v, 1, 6, _twips_cm)
            continue
        if key == 'font':
            st['font'] = _style_text('font', value, 40)
        elif key == 'asciiFont':
            st['ascii'] = _style_text('asciiFont', value, 40)
        elif key == 'size':
            st['size'] = _style_number('size', value, 5, 72, float)
        elif key == 'lineSpacing':
            if isinstance(value, str):
                m = re.fullmatch(r'\s*(\d+(?:\.\d+)?)\s*(pt|磅)\s*', value)
                if not m:
                    raise ValueError('styles.lineSpacing：倍数写成数字（如 1.5）；固定行距写成带单位的字符串（如 "28pt" 或 "28磅"）。')
                st['line'] = _style_number('lineSpacing', float(m.group(1)), 6, 80, lambda pt: int(round(pt * 20)))
                st['lineRule'] = 'exact'
            else:
                st['line'] = _style_number('lineSpacing', value, 0.5, 4, lambda x: int(round(x * 240)))
                st['lineRule'] = 'auto'
        elif key == 'spaceAfter':
            st['after'] = _style_number('spaceAfter', value, 0, 48, lambda pt: int(round(pt * 20)))
        elif key == 'firstLineIndent':
            st['firstLineChars'] = _style_number('firstLineIndent', value, 0, 4, int)
        elif key == 'headingFont':
            st['headingFonts'] = {lvl: _style_text('headingFont', value, 40) for lvl in range(1, 7)}
        elif key == 'headingSize':
            h1 = _style_number('headingSize', value, 5, 72, float)
            base = st['size']
            st['headingSizes'] = {1: h1, 2: max(base, h1 - 4), 3: max(base, h1 - 6), 4: base, 5: base, 6: base}
        elif key == 'headingBold':
            st['headingBoldLevels'] = set(range(1, 7)) if _style_bool('headingBold', value) else set()
        elif key == 'titleAlign':
            if value not in ('center', 'left'):
                raise ValueError('styles.titleAlign 只认 center 或 left。')
            st['titleAlign'] = value
        elif key == 'pageNumbers':
            st['pageNumbers'] = _style_bool('pageNumbers', value)
        elif key == 'header':
            st['header'] = _style_text('header', value, 100, allow_empty=True)
    return st, template


class _DocxWriter:
    PAGE_TEXT_WIDTH_EMU = 5731000  # A4 宽 11906 twips − 左右各 1440 = 9026 twips

    def __init__(self, workspace_dir, style=None):
        self.workspace_dir = workspace_dir
        self.st = style if style is not None else DOCX_TEMPLATES['default']  # 模板 + 覆盖之后的完整样式参数
        self.seen_body_para = False  # 公文模板用：主送机关（顶格那几行）只出现在正文之前
        self.rels = []          # (rid, type, target, mode)
        self.next_rid = 1
        self.media = []         # (name, bytes, ext)
        self.nums = []          # (numId, abstractNumId, startOverride)
        self.next_num = 3
        self.next_pic = 1
        self.stats = {'paragraphs': 0, 'tables': 0, 'images': 0, 'empty': 0, 'lists': 0}
        self.title = ''

    def rid(self, rel_type, target, mode=None):
        rid = 'rId%d' % self.next_rid
        self.next_rid += 1
        self.rels.append((rid, rel_type, target, mode))
        return rid

    def num(self, ordered, start=None):
        """每个列表块一个新编号实例：共用实例会让两个独立的有序列表接着上一个的号往下数。"""
        num_id = self.next_num
        self.next_num += 1
        self.nums.append((num_id, '1' if ordered else '0', start if ordered else None))
        return num_id

    # 行内 → runs
    def runs(self, tokens, bold=False, italic=False, strike=False, link=False):
        out = []
        for tok in tokens:
            kind = tok[0]
            if kind == 'text':
                out.append(self.run(tok[1], bold, italic, strike, link))
            elif kind == 'code':
                out.append('<w:r><w:rPr><w:rStyle w:val="CodeRun"/>%s</w:rPr><w:t xml:space="preserve">%s</w:t></w:r>'
                           % (self.fmt(bold, italic, strike, link), esc(tok[1])))
            elif kind == 'br':
                out.append('<w:r><w:br/></w:r>')
            elif kind == 'bold':
                out.append(self.runs(tok[1], True, italic, strike, link))
            elif kind == 'italic':
                out.append(self.runs(tok[1], bold, True, strike, link))
            elif kind == 'strike':
                out.append(self.runs(tok[1], bold, italic, True, link))
            elif kind == 'link':
                rid = self.rid(REL_OFFICE + 'hyperlink', tok[2], 'External')
                out.append('<w:hyperlink r:id="%s" w:history="1">%s</w:hyperlink>' % (rid, self.runs(tok[1], bold, italic, strike, True)))
            elif kind == 'image':
                out.append(self.image_run(tok[2], tok[1]))
        return ''.join(out)

    def fmt(self, bold, italic, strike, link=False):
        s = ''
        if link:
            s += '<w:rStyle w:val="Hyperlink"/>'
        if bold:
            s += '<w:b/><w:bCs/>'
        if italic:
            s += '<w:i/><w:iCs/>'
        if strike:
            s += '<w:strike/>'
        return s

    def run(self, text, bold=False, italic=False, strike=False, link=False):
        if not text:
            return ''
        pieces = text.split('\n')
        inner = '<w:br/>'.join('<w:t xml:space="preserve">%s</w:t>' % esc(p) for p in pieces)
        fmt = self.fmt(bold, italic, strike, link)
        return '<w:r>%s%s</w:r>' % ('<w:rPr>%s</w:rPr>' % fmt if fmt else '', inner)

    def image_run(self, src, alt):
        path = src
        if not os.path.isabs(path) and self.workspace_dir:
            path = os.path.join(self.workspace_dir, path)
        ext = os.path.splitext(path)[1].lower().lstrip('.')
        try:
            with open(path, 'rb') as f:
                data = f.read()
        except OSError:
            return self.run('[图片缺失：%s]' % src)
        if len(data) > 5 * 1024 * 1024:
            return self.run('[图片超过 5MB，未嵌入：%s]' % src)
        if ext not in ('png', 'jpg', 'jpeg', 'gif', 'bmp'):
            return self.run('[图片格式不支持（%s），未嵌入]' % ext)
        width, height = image_dims(data)
        cx = (width or 600) * 9525
        cy = (height or 400) * 9525
        if cx > self.PAGE_TEXT_WIDTH_EMU:
            cy = int(cy * self.PAGE_TEXT_WIDTH_EMU / cx)
            cx = self.PAGE_TEXT_WIDTH_EMU
        name = 'media/image%d.%s' % (self.next_pic, ext)
        pic_id = self.next_pic
        self.next_pic += 1
        self.media.append((name, data, ext))
        rid = self.rid(REL_OFFICE + 'image', name)
        self.stats['images'] += 1
        return (
            '<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">'
            '<wp:extent cx="%d" cy="%d"/><wp:docPr id="%d" name="Picture %d" descr="%s"/>'
            '<wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="%s" noChangeAspect="1"/></wp:cNvGraphicFramePr>'
            '<a:graphic xmlns:a="%s"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
            '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">'
            '<pic:nvPicPr><pic:cNvPr id="%d" name="%s"/><pic:cNvPicPr/></pic:nvPicPr>'
            '<pic:blipFill><a:blip r:embed="%s"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'
            '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="%d" cy="%d"/></a:xfrm>'
            '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>'
            '</wp:inline></w:drawing></w:r>'
        ) % (cx, cy, pic_id, pic_id, esc(alt or name), A_NS, A_NS, pic_id, esc(name), rid, cx, cy)

    def para(self, runs_xml, style=None, extra_ppr='', count=True):
        ppr = ''
        if style or extra_ppr:
            ppr = '<w:pPr>%s%s</w:pPr>' % ('<w:pStyle w:val="%s"/>' % style if style else '', extra_ppr)
        if count:
            self.stats['paragraphs'] += 1
        return '<w:p>%s%s</w:p>' % (ppr, runs_xml)

    # 块 → XML
    def render(self, blocks):
        out = []
        for idx, b in enumerate(blocks):
            t = b['type']
            if t == 'heading':
                text = self.plain(b['inl'])
                if not self.title:
                    self.title = text[:200]
                out.append(self.para(self.runs(b['inl']), 'Heading%d' % b['level']))
            elif t == 'para':
                out.append(self.para(self.runs(b['inl']), extra_ppr=self._body_indent(b['inl'])))
            elif t == 'quote':
                for tokens in b['paras']:
                    out.append(self.para(self.runs(tokens), 'Quote'))
            elif t == 'hr':
                self.stats['paragraphs'] += 1
                out.append('<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="auto"/></w:pBdr>%s</w:pPr></w:p>' % self._no_indent())
            elif t == 'code':
                for line in b['lines']:
                    self.stats['paragraphs'] += 1
                    out.append('<w:p><w:pPr><w:pStyle w:val="CodeBlock"/></w:pPr>%s</w:p>'
                               % ('<w:r><w:t xml:space="preserve">%s</w:t></w:r>' % esc(line) if line else ''))
            elif t == 'image':
                out.append(self.para(self.image_run(b['src'], b['alt']), extra_ppr=self._no_indent() + '<w:jc w:val="center"/>'))
                if b['alt']:
                    out.append(self.para(self.run(b['alt']), extra_ppr=self._no_indent() + '<w:jc w:val="center"/>'))
            elif t == 'list':
                self.stats['lists'] += 1
                nums = {}
                for it in b['items']:
                    key = it['ordered']
                    if key not in nums:
                        nums[key] = self.num(it['ordered'], it['number'] if it['ordered'] else None)
                    tokens = ([('text', it['prefix'])] if it['prefix'] else []) + it['inl']
                    out.append(self.para(self.runs(tokens), 'ListParagraph',
                                         '<w:numPr><w:ilvl w:val="%d"/><w:numId w:val="%d"/></w:numPr>' % (it['level'], nums[key])))
            elif t == 'table':
                out.append(self.table(b))
        if blocks and blocks[-1]['type'] == 'table':
            out.append('<w:p><w:pPr><w:spacing w:after="0"/>%s</w:pPr></w:p>' % self._no_indent())
            self.stats['empty'] += 1
        return ''.join(out)

    def _no_indent(self):
        """正文有首行缩进时，表格单元格 / 图片 / 分割线这些段落要把它关掉；没有缩进就什么都不加。"""
        return _NO_INDENT if self.st['firstLineChars'] else ''

    def _body_indent(self, tokens):
        """正文段落的段落属性：公文模板里顶格的主送机关（"XX："，只出现在正文之前）不缩进，其余按模板缩进。"""
        text = self.plain(tokens)
        if (self.st['addresseeFlush'] and not self.seen_body_para and len(text) <= 40
                and text.endswith(('：', ':'))):
            return _NO_INDENT
        self.seen_body_para = True
        return ''

    def plain(self, tokens):
        """记号列表 → 纯文字（算列宽、取标题用）。"""
        return tokens_text(tokens)

    def table(self, b):
        rows = b['rows']
        n_cols = max(len(r) for r in rows)
        rows = [r + [[]] * (n_cols - len(r)) for r in rows]
        align = b['align'] + ['left'] * (n_cols - len(b['align']))
        widths = []
        for c in range(n_cols):
            longest = 0
            for r in rows:
                longest = max(longest, sum(2 if ord(ch) > 0x2E7F else 1 for ch in self.plain(r[c])))
            widths.append(max(6, min(longest + 2, 60)))
        total = sum(widths)
        text_width = 9026
        widths = [max(900, int(text_width * w_ / total)) for w_ in widths]
        out = ['<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="%d" w:type="dxa"/>'
               '<w:tblLayout w:type="fixed"/><w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr>'
               '<w:tblGrid>%s</w:tblGrid>' % (sum(widths), ''.join('<w:gridCol w:w="%d"/>' % wd for wd in widths))]
        self.stats['tables'] += 1
        for r_idx, r in enumerate(rows):
            cells = []
            for c_idx, tokens in enumerate(r):
                ppr = '<w:spacing w:before="40" w:after="40" w:line="240" w:lineRule="auto"/>' + self._no_indent()
                if align[c_idx] != 'left':
                    ppr += '<w:jc w:val="%s"/>' % align[c_idx]
                runs = self.runs(tokens, bold=(r_idx == 0))
                tcpr = '<w:tcW w:w="%d" w:type="dxa"/>' % widths[c_idx]
                if r_idx == 0:
                    tcpr += '<w:shd w:val="clear" w:color="auto" w:fill="D9E2F3"/>'
                cells.append('<w:tc><w:tcPr>%s</w:tcPr><w:p><w:pPr>%s</w:pPr>%s</w:p></w:tc>' % (tcpr, ppr, runs))
            trpr = '<w:trPr><w:cantSplit/><w:tblHeader/></w:trPr>' if r_idx == 0 else '<w:trPr><w:cantSplit/></w:trPr>'
            self.stats['paragraphs'] += len(r)
            out.append('<w:tr>%s%s</w:tr>' % (trpr, ''.join(cells)))
        out.append('</w:tbl>')
        return ''.join(out)

    # 部件
    def document_xml(self, body_xml, footer_rid, even_footer_rid=None, header_rid=None):
        refs = ('<w:headerReference w:type="default" r:id="%s"/>' % header_rid if header_rid else '')
        if footer_rid:
            refs += '<w:footerReference w:type="default" r:id="%s"/>' % footer_rid
        if even_footer_rid:
            refs += '<w:footerReference w:type="even" r:id="%s"/>' % even_footer_rid
        m = self.st['margins']
        return (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<w:document xmlns:w="%s" xmlns:r="%s" xmlns:wp="%s"><w:body>%s'
            '<w:sectPr>%s<w:pgSz w:w="11906" w:h="16838"/>'
            '<w:pgMar w:top="%d" w:right="%d" w:bottom="%d" w:left="%d" w:header="851" w:footer="992" w:gutter="0"/>'
            '<w:cols w:space="425"/></w:sectPr></w:body></w:document>'
        ) % (W_NS, R_NS, WP_NS, body_xml, refs, m['top'], m['right'], m['bottom'], m['left'])

    def styles_xml(self):
        st = self.st
        sz = int(round(st['size'] * 2))
        no_ind = self._no_indent()
        body_ind = '<w:ind w:firstLineChars="%d"/>' % (st['firstLineChars'] * 100) if st['firstLineChars'] else ''
        heading = ''
        for lvl in range(1, 7):
            hsz = int(round(st['headingSizes'][lvl] * 2))
            font = '<w:rFonts w:ascii="%s" w:hAnsi="%s" w:eastAsia="%s"/>' % (st['headingAscii'][lvl], st['headingAscii'][lvl], st['headingFonts'][lvl])
            bold = '<w:b/><w:bCs/>' if lvl in st['headingBoldLevels'] else ''
            italic = '<w:i/><w:iCs/>' if st['headingItalic'] == lvl else ''
            jc = '<w:jc w:val="%s"/>' % st['titleAlign'] if (lvl == 1 and st['titleAlign'] != 'left') else ''
            heading += (
                '<w:style w:type="paragraph" w:styleId="Heading%d"><w:name w:val="heading %d"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>'
                '<w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="%d" w:after="120"/>%s%s<w:outlineLvl w:val="%d"/></w:pPr>'
                '<w:rPr>%s%s%s<w:sz w:val="%d"/><w:szCs w:val="%d"/></w:rPr></w:style>'
            ) % (lvl, lvl, 360 if lvl == 1 else 240, ('<w:ind w:firstLineChars="%d"/>' % (st['headingIndentChars'] * 100) if (lvl >= 2 and st['headingIndentChars']) else no_ind), jc, lvl - 1, font, bold, italic, hsz, hsz)
        quote_ind = ' w:firstLineChars="0" w:firstLine="0"' if st['firstLineChars'] else ''
        return (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<w:styles xmlns:w="%s">'
            '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="%s" w:hAnsi="%s" w:eastAsia="%s" w:cs="Times New Roman"/>'
            '<w:sz w:val="%d"/><w:szCs w:val="%d"/><w:lang w:val="en-US" w:eastAsia="zh-CN" w:bidi="ar-SA"/></w:rPr></w:rPrDefault>'
            '<w:pPrDefault><w:pPr><w:spacing w:after="%d" w:line="%d" w:lineRule="%s"/>%s</w:pPr></w:pPrDefault></w:docDefaults>'
            '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
            '%s'
            '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/>'
            '<w:pPr><w:spacing w:after="60"/>%s</w:pPr></w:style>'
            '<w:style w:type="paragraph" w:styleId="CodeBlock"><w:name w:val="Code Block"/><w:basedOn w:val="Normal"/>'
            '<w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/>%s</w:pPr>'
            '<w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="等线"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr></w:style>'
            '<w:style w:type="character" w:styleId="CodeRun"><w:name w:val="Code Run"/><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>'
            '<w:sz w:val="20"/><w:szCs w:val="20"/><w:shd w:val="clear" w:color="auto" w:fill="EDEDED"/></w:rPr></w:style>'
            '<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:qFormat/>'
            '<w:pPr><w:pBdr><w:left w:val="single" w:sz="12" w:space="8" w:color="BFBFBF"/></w:pBdr>'
            '<w:spacing w:after="120"/><w:ind w:left="360" w:right="360"%s/></w:pPr>'
            '<w:rPr><w:i/><w:iCs/><w:color w:val="595959"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:style>'
            '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>'
            '<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/>'
            '<w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar>'
            '<w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr></w:style>'
            '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/>'
            '<w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
            '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
            '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
            '</w:tblBorders></w:tblPr><w:tblCellMar><w:top w:w="40" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="40" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:style>'
            '</w:styles>'
        ) % (W_NS, st['ascii'], st['ascii'], st['font'], sz, sz, st['after'], st['line'], st['lineRule'], body_ind,
             heading, no_ind, no_ind, quote_ind)

    def numbering_xml(self):
        bullet_levels = ''
        marks = ['•', '◦', '▪', '•', '◦', '▪']
        for lvl in range(6):
            bullet_levels += (
                '<w:lvl w:ilvl="%d"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="%s"/><w:lvlJc w:val="left"/>'
                '<w:pPr><w:ind w:left="%d" w:hanging="360"/></w:pPr><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:hint="default"/></w:rPr></w:lvl>'
            ) % (lvl, marks[lvl], 720 * (lvl + 1))
        decimal_levels = ''
        for lvl in range(6):
            decimal_levels += (
                '<w:lvl w:ilvl="%d"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%%%d."/><w:lvlJc w:val="left"/>'
                '<w:pPr><w:ind w:left="%d" w:hanging="360"/></w:pPr></w:lvl>'
            ) % (lvl, lvl + 1, 720 * (lvl + 1))
        nums = '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'
        for num_id, abstract, start in self.nums:
            override = '<w:lvlOverride w:ilvl="0"><w:startOverride w:val="%d"/></w:lvlOverride>' % start if start and start != 1 else ''
            nums += '<w:num w:numId="%d"><w:abstractNumId w:val="%s"/>%s</w:num>' % (num_id, abstract, override)
        return (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<w:numbering xmlns:w="%s"><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>%s</w:abstractNum>'
            '<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>%s</w:abstractNum>%s</w:numbering>'
        ) % (W_NS, bullet_levels, decimal_levels, nums)

    def _field_runs(self, code, rpr):
        return ('<w:r>%s<w:fldChar w:fldCharType="begin"/></w:r><w:r>%s<w:instrText xml:space="preserve"> %s </w:instrText></w:r>'
                '<w:r>%s<w:fldChar w:fldCharType="separate"/></w:r><w:r>%s<w:t>1</w:t></w:r><w:r>%s<w:fldChar w:fldCharType="end"/></w:r>'
                ) % ((rpr,) * 2 + (code,) + (rpr,) * 3)

    def footer_xml(self, even=False):
        if self.st['pageNumberStyle'] == 'dash':
            # 公文页码：四号宋体，两侧一字线；单页靠右、双页靠左
            rpr = '<w:rPr><w:rFonts w:ascii="宋体" w:hAnsi="宋体" w:eastAsia="宋体"/><w:sz w:val="28"/></w:rPr>'
            return (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<w:ftr xmlns:w="%s"><w:p><w:pPr><w:jc w:val="%s"/><w:spacing w:after="0"/></w:pPr>'
                '<w:r>%s<w:t xml:space="preserve">\u2014 </w:t></w:r>%s'
                '<w:r>%s<w:t xml:space="preserve"> \u2014</w:t></w:r></w:p></w:ftr>'
            ) % (W_NS, 'left' if even else 'right', rpr, self._field_runs('PAGE', rpr), rpr)
        rpr = '<w:rPr><w:sz w:val="18"/></w:rPr>'
        return (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<w:ftr xmlns:w="%s"><w:p><w:pPr><w:jc w:val="center"/><w:spacing w:after="0"/></w:pPr>'
            '<w:r>%s<w:t xml:space="preserve">第 </w:t></w:r>%s'
            '<w:r>%s<w:t xml:space="preserve"> 页 / 共 </w:t></w:r>%s'
            '<w:r>%s<w:t xml:space="preserve"> 页</w:t></w:r></w:p></w:ftr>'
        ) % (W_NS, rpr, self._field_runs('PAGE', rpr), rpr, self._field_runs('NUMPAGES', rpr), rpr)

    def header_xml(self, text):
        return (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<w:hdr xmlns:w="%s"><w:p><w:pPr><w:jc w:val="center"/></w:pPr>'
            '<w:r><w:rPr><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve">%s</w:t></w:r></w:p></w:hdr>'
        ) % (W_NS, esc(text))

    def settings_xml(self):
        return (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<w:settings xmlns:w="%s"><w:defaultTabStop w:val="420"/>%s<w:characterSpacingControl w:val="compressPunctuation"/>'
            '<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat>'
            '<w:themeFontLang w:val="en-US" w:eastAsia="zh-CN"/></w:settings>'
        ) % (W_NS, '<w:evenAndOddHeaders/>' if self.st['pageNumberStyle'] == 'dash' else '')

    def core_xml(self, now_iso):
        return (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" '
            'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
            '<dc:title>%s</dc:title><dc:creator>CORAL</dc:creator><cp:lastModifiedBy>CORAL</cp:lastModifiedBy>'
            '<dcterms:created xsi:type="dcterms:W3CDTF">%s</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">%s</dcterms:modified>'
            '</cp:coreProperties>'
        ) % (esc(self.title or '文档'), now_iso, now_iso)

    def write(self, path, blocks):
        body = self.render(blocks)
        page_numbers = bool(self.st['pageNumbers'])
        dash = page_numbers and self.st['pageNumberStyle'] == 'dash'
        footer_rid = self.rid(REL_OFFICE + 'footer', 'footer1.xml') if page_numbers else None
        even_rid = self.rid(REL_OFFICE + 'footer', 'footer2.xml') if dash else None
        header_text = self.st['header']
        if header_text == '(标题)':
            header_text = self.title  # 报告模板：页眉写文档标题（正文里第一个标题）
        header_rid = self.rid(REL_OFFICE + 'header', 'header1.xml') if header_text else None
        extra_types = ''.join(
            '<Override PartName="%s" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.%s+xml"/>' % (part, kind)
            for part, kind in ((('/word/header1.xml', 'header') if header_rid else ('', '')), (('/word/footer2.xml', 'footer') if even_rid else ('', ''))) if part)
        content_types = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Types xmlns="%s"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>'
            '<Default Extension="jpeg" ContentType="image/jpeg"/><Default Extension="jpg" ContentType="image/jpeg"/>'
            '<Default Extension="gif" ContentType="image/gif"/><Default Extension="bmp" ContentType="image/bmp"/>'
            '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
            '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
            '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>'
            '%s'
            '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>'
            '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>'
            '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
            '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>'
        ) % (CT_NS, extra_types)
        root_rels = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="%s"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
            '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
            '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>'
        ) % PKG_REL_NS
        rel_items = [
            ('rIdS', 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles', 'styles.xml', None),
            ('rIdN', 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering', 'numbering.xml', None),
            ('rIdC', 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings', 'settings.xml', None),
        ]
        rels_xml = ''.join('<Relationship Id="%s" Type="%s" Target="%s"%s/>' % (rid, t, target, ' TargetMode="%s"' % mode if mode else '')
                           for rid, t, target, mode in rel_items + self.rels)
        doc_rels = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="%s">%s</Relationships>'
        ) % (PKG_REL_NS, rels_xml)
        app_xml = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" '
            'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>CORAL</Application></Properties>'
        )
        now_iso = datetime.utcnow().strftime('%Y-%m-%dT%H:%M:%SZ')
        os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
        with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as z:
            z.writestr('[Content_Types].xml', content_types)
            z.writestr('_rels/.rels', root_rels)
            z.writestr('word/document.xml', self.document_xml(body, footer_rid, even_rid, header_rid))
            z.writestr('word/_rels/document.xml.rels', doc_rels)
            z.writestr('word/styles.xml', self.styles_xml())
            z.writestr('word/numbering.xml', self.numbering_xml())
            if footer_rid:
                z.writestr('word/footer1.xml', self.footer_xml())
            if even_rid:
                z.writestr('word/footer2.xml', self.footer_xml(even=True))
            if header_rid:
                z.writestr('word/header1.xml', self.header_xml(header_text))
            z.writestr('word/settings.xml', self.settings_xml())
            z.writestr('docProps/core.xml', self.core_xml(now_iso))
            z.writestr('docProps/app.xml', app_xml)
            for name, data, _ext in self.media:
                z.writestr('word/' + name, data)
        return self.stats


def write_docx(path, content, workspace_dir, template='default', styles=None):
    """Markdown → .docx。template 是模板名（default / report / official），styles 是逐项覆盖（见 DOCX_STYLE_KEYS）。
    模板名、键或值不合法时抛 ValueError（调用方原话转给模型）。"""
    style, template = resolve_docx_style(template, styles)
    wr = _DocxWriter(workspace_dir, style)
    blocks = parse_markdown(content)
    stats = wr.write(path, blocks)
    stats['blocks'] = len(blocks)
    stats['template'] = template
    stats['style'] = {
        'font': style['font'], 'size': style['size'],
        'lineSpacing': ('%gpt' % (style['line'] / 20)) if style['lineRule'] == 'exact' else '%g' % (style['line'] / 240),
        'firstLineIndent': style['firstLineChars'], 'titleAlign': style['titleAlign'],
        'marginsCm': {k: round(v / 566.929, 1) for k, v in style['margins'].items()},
        'pageNumbers': style['pageNumbers'], 'header': style['header'],
    }
    return stats



# ═════════════════════════════════════════════════════════════════════════
#  写入：Markdown / JSON → .xlsx（纯标准库）
# ═════════════════════════════════════════════════════════════════════════

XLSX_MAX_CELLS = 500_000
XLSX_S_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
_DATE_RE = re.compile(r'^(\d{4})-(\d{1,2})-(\d{1,2})$')
_DATETIME_RE = re.compile(r'^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$')
_INT_RE = re.compile(r'^-?(?:0|[1-9]\d*)$')
_FLOAT_RE = re.compile(r'^-?(?:0|[1-9]\d*)\.\d+$')
_GROUPED_RE = re.compile(r'^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$')
_PCT_RE = re.compile(r'^-?\d+(?:\.\d+)?%$')


def tokens_text(tokens):
    """Markdown 行内记号 → 纯文字（算列宽、取表格单元格、取标题都用它）。"""
    out = []
    for tok in tokens:
        kind = tok[0]
        if kind in ('text', 'code'):
            out.append(tok[1])
        elif kind == 'br':
            out.append('\n')
        elif kind in ('bold', 'italic', 'strike', 'link'):
            out.append(tokens_text(tok[1]))
        elif kind == 'image':
            out.append(tok[1])
    return ''.join(out)


def _col_letter(idx):
    s = ''
    n = idx + 1
    while n > 0:
        n, rem = divmod(n - 1, 26)
        s = chr(65 + rem) + s
    return s


def _xlsx_cell(value):
    """一个值 → (样式号, 类型属性, 单元格内容 XML)；None 表示空格子。
    看着像数字 / 日期 / 百分比 / 布尔 / 公式的就按那种类型写（Excel 打开后能直接算），其余按文字。"""
    if value is None:
        return None
    if isinstance(value, bool):
        return (0, 'b', '<v>%d</v>' % (1 if value else 0))
    if isinstance(value, (int, float)):
        if isinstance(value, float) and (value != value or value in (float('inf'), float('-inf'))):
            value = str(value)
        else:
            return (0, None, '<v>%s</v>' % (_xlsx_num(value) if isinstance(value, float) else value))
    text = str(value).strip()
    if text == '':
        return None
    if text in ('TRUE', 'FALSE'):
        return (0, 'b', '<v>%d</v>' % (1 if text == 'TRUE' else 0))
    if text.startswith('=') and len(text) > 1:
        return (0, None, '<f>%s</f>' % esc(text[1:]))
    m = _DATE_RE.match(text) or _DATETIME_RE.match(text)
    if m:
        try:
            parts = [int(p) if p is not None else 0 for p in m.groups()]
            if _DATE_RE.match(text):
                days = (datetime(parts[0], parts[1], parts[2]) - datetime(1899, 12, 30)).days
                return (2, None, '<v>%d</v>' % days)
            dt = datetime(parts[0], parts[1], parts[2], parts[3], parts[4], parts[5] or 0)
            days = (dt - datetime(1899, 12, 30)).total_seconds() / 86400
            return (3, None, '<v>%s</v>' % _xlsx_num(round(days, 6)))
        except ValueError:
            pass
    if (_INT_RE.match(text) and len(text.lstrip('-')) <= 15) or _FLOAT_RE.match(text) or _GROUPED_RE.match(text):
        return (0, None, '<v>%s</v>' % text.replace(',', ''))
    if _PCT_RE.match(text):
        return (4, None, '<v>%s</v>' % _xlsx_num(float(text[:-1]) / 100))
    return (0, 'inlineStr', '<is><t xml:space="preserve">%s</t></is>' % esc(text))


def _display_width(text):
    return sum(2 if ord(ch) > 0x2E7F else 1 for ch in str(text))


def _sheet_name(raw, used, fallback):
    name = re.sub(r'[\[\]:*?/\\]', ' ', str(raw or '')).strip() or fallback
    name = name[:31]
    base, n = name, 2
    while name.lower() in used:
        suffix = ' (%d)' % n
        name = base[:31 - len(suffix)] + suffix
        n += 1
    used.add(name.lower())
    return name


def parse_sheets(content):
    """输入 → [{name, rows}]。JSON：{"sheets":[{"name","columns","rows"}]} 或单个 {"columns","rows"}、二维数组；
    否则按 Markdown：# / ## 标题给表名，每个表格一张 sheet（没标题的叫 Sheet1、Sheet2…）。"""
    text = (content or '').strip()
    if not text:
        raise ValueError('内容为空')
    sheets = []
    if text[0] in '{[':
        data = json.loads(text)
        if isinstance(data, list):
            data = [{'name': 'Sheet1', 'rows': data}] if all(isinstance(r, list) for r in data) else data
        items = data.get('sheets') if isinstance(data, dict) and 'sheets' in data else [data]
        for i, sh in enumerate(items, 1):
            if not isinstance(sh, dict):
                raise ValueError('JSON 里每张表要是一个对象（name / columns / rows）')
            rows = []
            columns = sh.get('columns', sh.get('headers'))
            if columns is not None and sh.get('header', True):
                rows.append(list(columns))
            for r in sh.get('rows') or []:
                rows.append(list(r) if isinstance(r, list) else [r])
            sheets.append({'name': sh.get('name') or 'Sheet%d' % i, 'rows': rows})
    else:
        used_name, n = None, 0
        for b in parse_markdown(text):
            if b['type'] == 'heading':
                used_name = tokens_text(b['inl']).strip()
            elif b['type'] == 'table':
                n += 1
                sheets.append({'name': used_name or 'Sheet%d' % n, 'rows': [[tokens_text(cell) for cell in r] for r in b['rows']]})
                used_name = None
    if not sheets:
        raise ValueError('没有找到表格：给 Markdown 表格（第一行是表头），或 JSON（{"sheets":[{"name","columns","rows"}]}）')
    return sheets


XLSX_STYLES_XML = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<styleSheet xmlns="%s">'
    '<numFmts count="3"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/><numFmt numFmtId="165" formatCode="yyyy\\-mm\\-dd hh:mm"/>'
    '<numFmt numFmtId="166" formatCode="0.##%%"/></numFmts>'
    '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FF1F3864"/><name val="Calibri"/></font></fonts>'
    '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
    '<fill><patternFill patternType="solid"><fgColor rgb="FFD9E2F3"/><bgColor indexed="64"/></patternFill></fill></fills>'
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    '<cellXfs count="5">'
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>'
    '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
    '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
    '<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
    '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'
) % XLSX_S_NS


def _xlsx_num(value):
    """数字 → Excel 认的写法：科学计数法要大写 E、指数不带前导零（1e-05 → 1E-5）。"""
    text = '{:.15g}'.format(float(value))
    return re.sub(r'[eE]([+-])0(\d)$', r'E\1\2', text).replace('e', 'E')


def write_csv(path, content):
    """Markdown 表格或 JSON → .csv / .tsv：给 Excel / WPS 用户用的那种。
    UTF-8 带 BOM（Excel 双击打开中文不乱码）、CRLF 换行、字段按 RFC 4180 转义（含逗号 / 引号 / 换行的才加引号）。
    有多张表时只写第一张，其余的在返回里说明。"""
    import csv as _csv
    sheets = parse_sheets(content)
    first = sheets[0]['rows']
    delimiter = '\t' if os.path.splitext(path)[1].lower() == '.tsv' else ','
    os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
    cells = 0
    with open(path, 'w', encoding='utf-8-sig', newline='') as f:
        writer = _csv.writer(f, delimiter=delimiter, lineterminator='\r\n', quoting=_csv.QUOTE_MINIMAL)
        for row in first:
            if not any(c is not None and str(c).strip() != '' for c in row):
                continue
            writer.writerow(['' if c is None else (c if isinstance(c, str) else _xlsx_num(c) if isinstance(c, float) else str(c)) for c in row])
            cells += len(row)
    return {'rows': sum(1 for r in first if any(c is not None and str(c).strip() != '' for c in r)), 'cells': cells,
            'sheetsGiven': len(sheets), 'sheetsSkipped': len(sheets) - 1, 'bom': True, 'lineEnding': 'CRLF'}


def write_xlsx(path, content):
    sheets = parse_sheets(content)
    used_names, names, total_rows, total_cells = set(), [], 0, 0
    parts = []
    for idx, sh in enumerate(sheets, 1):
        name = _sheet_name(sh['name'], used_names, 'Sheet%d' % idx)
        names.append(name)
        rows = sh['rows']
        total_rows += len(rows)
        total_cells += sum(1 for r in rows for c in r if c is not None and str(c).strip() != '')
        n_cols = max((len(r) for r in rows), default=0)
        widths = []
        for c in range(n_cols):
            longest = max((_display_width(r[c]) if c < len(r) else 0) for r in rows[:300]) if rows else 0
            widths.append(max(8, min(longest + 2, 50)))
        row_xml = []
        for r_idx, row in enumerate(rows, 1):
            if not any(c is not None and str(c).strip() != '' for c in row):
                continue
            cells = []
            for c_idx, value in enumerate(row):
                cell = _xlsx_cell(value)
                if cell is None:
                    continue
                style, ctype, inner = cell
                if r_idx == 1 and style == 0:
                    style = 1  # 表头：加粗 + 底色（本来就是日期 / 百分比的格子保留它自己的格式）
                cells.append('<c r="%s%d"%s%s>%s</c>' % (_col_letter(c_idx), r_idx, ' s="%d"' % style if style else '', ' t="%s"' % ctype if ctype else '', inner))
            row_xml.append('<row r="%d">%s</row>' % (r_idx, ''.join(cells)))
        cols_xml = ''.join('<col min="%d" max="%d" width="%d" customWidth="1"/>' % (c + 1, c + 1, w) for c, w in enumerate(widths))
        ref = 'A1:%s%d' % (_col_letter(max(n_cols - 1, 0)), len(rows)) if len(rows) >= 2 else ''
        parts.append((
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<worksheet xmlns="%s"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
            '</sheetView></sheetViews><sheetFormatPr defaultRowHeight="16"/><cols>%s</cols><sheetData>%s</sheetData>%s</worksheet>'
        ) % (XLSX_S_NS, cols_xml, ''.join(row_xml), ('<autoFilter ref="%s"/>' % ref) if ref else ''))
    if total_cells > XLSX_MAX_CELLS:
        raise ValueError('表格太大（%d 个单元格，上限 %d）：请分批写或拆成多张表' % (total_cells, XLSX_MAX_CELLS))
    count = len(sheets)
    content_types = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="%s"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>%s</Types>'
    ) % (CT_NS, ''.join('<Override PartName="/xl/worksheets/sheet%d.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' % i for i in range(1, count + 1)))
    os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', content_types)
        z.writestr('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="%s">'
                   '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
                   '</Relationships>' % PKG_REL_NS)
        z.writestr('xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<workbook xmlns="%s" xmlns:r="%s"><workbookPr/><sheets>%s</sheets></workbook>' % (
                       XLSX_S_NS, R_NS, ''.join('<sheet name="%s" sheetId="%d" r:id="rId%d"/>' % (esc(n), i, i) for i, n in enumerate(names, 1))))
        z.writestr('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="%s">%s'
                   '<Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>' % (
                       PKG_REL_NS, ''.join('<Relationship Id="rId%d" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet%d.xml"/>' % (i, i) for i in range(1, count + 1))))
        z.writestr('xl/styles.xml', XLSX_STYLES_XML)
        for i, xml in enumerate(parts, 1):
            z.writestr('xl/worksheets/sheet%d.xml' % i, xml)
    return {'sheets': count, 'rows': total_rows, 'cells': total_cells, 'names': names}


def rels_xml(items):
    """包关系文件：[(rId, 类型, 目标), …]"""
    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="%s">%s</Relationships>'
            % (PKG_REL_NS, ''.join('<Relationship Id="%s" Type="%s" Target="%s"/>' % (rid, t, target) for rid, t, target in items)))


def core_props(title, now_iso=None):
    now_iso = now_iso or datetime.utcnow().strftime('%Y-%m-%dT%H:%M:%SZ')
    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" '
            'xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
            '<dc:title>%s</dc:title><dc:creator>CORAL</dc:creator><cp:lastModifiedBy>CORAL</cp:lastModifiedBy>'
            '<dcterms:created xsi:type="dcterms:W3CDTF">%s</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">%s</dcterms:modified></cp:coreProperties>'
            % (esc(title or '文档'), now_iso, now_iso))


# ─── 写入：Markdown → PowerPoint（.pptx，纯标准库）──────────────────────────────────────────────────────────────

PPT_A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
PPT_P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
PPT_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
PPT_SLIDE_W, PPT_SLIDE_H = 12192000, 6858000  # 16:9，单位 EMU
PPT_FONT_LATIN, PPT_FONT_EA = 'Calibri', '微软雅黑'


def _pptx_plan(blocks):
    """Markdown 块 → 幻灯片：第一个一级标题是封面；之后每个标题起一页（标题就是页标题）；
    段落、列表、引用、代码都是要点（列表的层级带进去）；表格画成表格；图片按工作区相对路径嵌进去。"""
    slides = []

    def new_slide(title, cover=False):
        sl = {'title': title, 'cover': cover, 'items': [], 'tables': [], 'images': []}
        slides.append(sl)
        return sl

    for b in blocks:
        t = b['type']
        if t == 'heading':
            if b['level'] == 1 and not any(sl['cover'] for sl in slides):
                new_slide(tokens_text(b['inl']), cover=True)
            else:
                new_slide(tokens_text(b['inl']))
        elif t == 'table':
            cur = slides[-1] if slides else new_slide('')
            cur['tables'].append([[tokens_text(c) for c in r] for r in b['rows']])
        elif t == 'image':
            cur = slides[-1] if slides else new_slide('')
            cur['images'].append((b['src'], b['alt']))
        elif t == 'para':
            cur = slides[-1] if slides else new_slide('')
            cur['items'].append((0, b['inl'], 'para'))
        elif t == 'list':
            cur = slides[-1] if slides else new_slide('')
            for it in b['items']:
                cur['items'].append((min(it['level'], 3), it['inl'], 'bullet'))
        elif t == 'quote':
            cur = slides[-1] if slides else new_slide('')
            for tokens in b['paras']:
                cur['items'].append((0, tokens, 'quote'))
        elif t == 'code':
            cur = slides[-1] if slides else new_slide('')
            for line in b['lines']:
                cur['items'].append((0, [('text', line)], 'code'))
        # hr：不做要点（页与页的区分靠标题）
    if not slides:
        new_slide('')
    return slides


def _a_runs(tokens, sz, bold=False, italic=False, mono=False):
    out = []
    for tok in tokens:
        kind = tok[0]
        if kind == 'text':
            out.append('<a:r><a:rPr lang="zh-CN" sz="%d"%s%s%s><a:latin typeface="%s"/><a:ea typeface="%s"/></a:rPr><a:t>%s</a:t></a:r>'
                       % (sz, ' b="1"' if bold else '', ' i="1"' if italic else '', ' u="sng"' if False else '',
                          'Consolas' if mono else PPT_FONT_LATIN, PPT_FONT_EA, esc(tok[1])))
        elif kind == 'br':
            out.append('<a:br/>')
        elif kind == 'bold':
            out.append(_a_runs(tok[1], sz, True, italic, mono))
        elif kind == 'italic':
            out.append(_a_runs(tok[1], bold, True, mono))
        elif kind == 'strike':
            out.append(_a_runs(tok[1], sz, bold, italic, mono).replace('<a:rPr ', '<a:rPr strike="sngStrike" ', 1) if tok[1] else '')
        elif kind == 'code':
            out.append('<a:r><a:rPr lang="zh-CN" sz="%d"><a:solidFill><a:srgbClr val="C7254E"/></a:solidFill><a:latin typeface="Consolas"/><a:ea typeface="%s"/></a:rPr><a:t>%s</a:t></a:r>'
                       % (sz - 200, PPT_FONT_EA, esc(tok[1])))
        elif kind == 'link':
            out.append('<a:r><a:rPr lang="zh-CN" sz="%d" u="sng"><a:solidFill><a:srgbClr val="4A90E8"/></a:solidFill><a:latin typeface="%s"/><a:ea typeface="%s"/></a:rPr><a:t>%s</a:t></a:r>'
                       % (sz, PPT_FONT_LATIN, PPT_FONT_EA, esc(tok[2] if kind == 'link' and len(tok) > 2 and not tok[1] else tok[1])))
        elif kind == 'image':
            out.append('<a:r><a:rPr lang="zh-CN" sz="%d"/><a:t>[图片]</a:t></a:r>' % sz)
    return ''.join(out)


def _a_para(tokens, level=0, sz=2000, bullet=True, italic=False, mono=False, align=None):
    ppr = '<a:pPr%s%s>' % (' lvl="%d"' % level if level else '', ' algn="%s"' % align if align else '')
    if bullet:
        ppr += '<a:buFont typeface="Arial"/><a:buChar char="%s"/>' % ('•', '–', '·', '·')[min(level, 3)]
    else:
        ppr += '<a:buNone/>'
    ppr += '</a:pPr>'
    return '<a:p>%s%s</a:p>' % (ppr, _a_runs(tokens, sz, italic=italic, mono=mono))


def _pptx_shape(placeholder, idx, x, y, cx, cy, paras):
    ph = '<p:ph type="%s"%s/>' % (placeholder, ' idx="1"' if placeholder == 'body' else '')  # 标题占位符不带 idx，正文占位符 idx=1
    return ('<p:sp><p:nvSpPr><p:cNvPr id="%d" name="%s %d"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr>%s</p:nvPr></p:nvSpPr>'
            '<p:spPr><a:xfrm><a:off x="%d" y="%d"/><a:ext cx="%d" cy="%d"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>'
            '<p:txBody><a:bodyPr><a:normAutofit/></a:bodyPr><a:lstStyle/>%s</p:txBody></p:sp>'
            % (idx, placeholder, idx, ph, x, y, cx, cy, paras))


def _pptx_table(rows, sid, x, y, cx):
    n_cols = max(len(r) for r in rows)
    rows = [r + [''] * (n_cols - len(r)) for r in rows]
    col_w = cx // max(1, n_cols)
    trs = []
    for ri, r in enumerate(rows):
        cells = []
        for c in r:
            longest = max((len(line) for line in str(c).split('\n')), default=0)
            lines = sum(max(1, -(-len(line) // max(8, col_w // 190500 * 2))) for line in str(c).split('\n')) or 1
            fill = '<a:solidFill><a:srgbClr val="D9E2F3"/></a:solidFill>' if ri == 0 else ''
            paras = ''.join('<a:p><a:pPr/><a:r><a:rPr lang="zh-CN" sz="1400"%s><a:latin typeface="%s"/><a:ea typeface="%s"/></a:rPr><a:t>%s</a:t></a:r></a:p>'
                            % (' b="1"' if ri == 0 else '', PPT_FONT_LATIN, PPT_FONT_EA, esc(line)) for line in str(c).split('\n')) or '<a:p><a:pPr/><a:endParaRPr lang="zh-CN"/></a:p>'
            cells.append('<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>%s</a:txBody><a:tcPr>%s</a:tcPr></a:tc>' % (paras, fill))
        trs.append('<a:tr h="%d">%s</a:tr>' % (max(370840, 330000 * max(1, lines) + 100000), ''.join(cells)))
    tbl = ('<a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid>%s</a:tblGrid>%s</a:tbl>'
           % (''.join('<a:gridCol w="%d"/>' % col_w for _ in range(n_cols)), ''.join(trs)))
    return ('<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="%d" name="Table %d"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>'
            '<p:xfrm><a:off x="%d" y="%d"/><a:ext cx="%d" cy="%d"/></p:xfrm>'
            '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">%s</a:graphicData></a:graphic></p:graphicFrame>'
            % (sid, sid, x, y, cx, sum(int(re.search(r'h="(\d+)"', tr).group(1)) for tr in trs), tbl))


def _pptx_picture(src, alt, sid, rid, x, y, max_cx, workspace_dir):
    path = src if os.path.isabs(src) or not workspace_dir else os.path.join(workspace_dir, src)
    try:
        with open(path, 'rb') as f:
            data = f.read()
    except OSError:
        return None, None, '[图片缺失：%s]' % src
    if len(data) > 5 * 1024 * 1024:
        return None, None, '[图片超过 5MB，未嵌入：%s]' % src
    ext = os.path.splitext(path)[1].lower().lstrip('.')
    if ext not in ('png', 'jpg', 'jpeg', 'gif', 'bmp'):
        return None, None, '[图片格式不支持（%s），未嵌入]' % ext
    width, height = image_dims(data)
    cx = (width or 600) * 9525
    cy = (height or 400) * 9525
    max_cy = 2400000
    if cx > max_cx or cy > max_cy:
        scale = min(max_cx / cx, max_cy / cy)
        cx, cy = int(cx * scale), int(cy * scale)
    xml = ('<p:pic><p:nvPicPr><p:cNvPr id="%d" name="Picture %d" descr="%s"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>'
           '<p:blipFill><a:blip r:embed="%s"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>'
           '<p:spPr><a:xfrm><a:off x="%d" y="%d"/><a:ext cx="%d" cy="%d"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>'
           % (sid, sid, esc(alt or ''), rid, x, y, cx, cy))
    return xml, (ext, data), None


def _pptx_slide_xml(sl, idx, rels, workspace_dir):
    """一页：标题占位符在上，下面依次是要点、图片、表格。内容多了 PowerPoint 会自动缩小要点字号（normAutofit）。"""
    cover = sl['cover']
    left, width = 685800, PPT_SLIDE_W - 2 * 685800
    title_paras = '<a:p><a:pPr algn="%s"/><a:r><a:rPr lang="zh-CN" sz="%d" b="1"><a:latin typeface="%s"/><a:ea typeface="%s"/></a:rPr><a:t>%s</a:t></a:r></a:p>' \
        % ('ctr' if cover else 'l', 4400 if cover else 3200, PPT_FONT_LATIN, PPT_FONT_EA, esc(sl['title']))
    shapes = [_pptx_shape('title', 2, left, 1600200 if cover else 457200, width, 914400, title_paras)]
    sid = 3
    y = 3200400 if cover else 1600200
    bottom = PPT_SLIDE_H - 457200
    paras = []
    for level, tokens, style in sl['items']:
        if style == 'code':
            paras.append(_a_para(tokens, 0, 1600, bullet=False, mono=True))
        elif style == 'quote':
            paras.append(_a_para(tokens, 0, 1800, italic=True))
        else:
            paras.append(_a_para(tokens, 0 if cover else level, 2000 if not cover else 2400, bullet=not cover))
    estimates = {'bullet': 1, 'para': 1, 'quote': 1, 'code': 1}
    est_lines = sum(max(1, -(-len(tokens_text(tk)) // 34)) * (1.2 if lvl else 1) for lvl, tk, st in sl['items'] for _ in [0])
    body_h = max(457200, int(est_lines * 380000)) if sl['items'] else 0
    if paras:
        shapes.append(_pptx_shape('body', 3, left, y, width, min(body_h, bottom - y), ''.join(paras)))
        sid += 1
        y += min(body_h, bottom - y) + 91440
    media = []
    for src, alt in sl['images']:
        rid = 'rIdImg%d' % sid
        xml, media_item, problem = _pptx_picture(src, alt, sid, rid, left, y, width, workspace_dir)
        if xml:
            shapes.append(xml)
            rels.append((rid, 'image', 'media/image%d.%s' % (sid, media_item[0])))
            media.append(('media/image%d.%s' % (sid, media_item[0]), media_item[1]))
            y += 1800000
        else:
            shapes.append(_pptx_shape('body', sid, left, y, width, 457200, _a_para([('text', problem)], 0, 1800, bullet=False)))
            y += 548640
        sid += 1
    for rows in sl['tables']:
        if y < bottom - 600000:
            shapes.append(_pptx_table(rows, sid, left, y, width))
            sid += 1
            y += 600000 + 370840 * len(rows)
    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<p:sld xmlns:a="%s" xmlns:r="%s" xmlns:p="%s"><p:cSld><p:spTree>'
            '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>'
            '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>%s</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>'
            % (PPT_A, PPT_R, PPT_P, ''.join(shapes))), media


PPTX_MASTER = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<p:sldMaster xmlns:a="%s" xmlns:r="%s" xmlns:p="%s"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>'
    '<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>'
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/>'
    '<p:txBody><a:body/><a:lstStyle><a:lvl1pPr algn="l"><a:defRPr sz="3200" b="1"><a:latin typeface="%s"/><a:ea typeface="%s"/></a:defRPr></a:lvl1pPr></a:lstStyle><a:p><a:r><a:rPr lang="zh-CN"/><a:t>‹#›</a:t></a:r></a:p></p:txBody></p:sp>'
    '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Content Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/>'
    '<p:txBody><a:body/><a:lstStyle><a:lvl1pPr><a:defRPr sz="2000"><a:latin typeface="%s"/><a:ea typeface="%s"/></a:defRPr></a:lvl1pPr></a:lstStyle><a:p><a:pPr><a:buNone/></a:pPr><a:endParaRPr lang="zh-CN"/></a:p></p:txBody></p:sp>'
    '</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>'
    '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle><a:lvl1pPr algn="l"><a:defRPr sz="3200" b="1"/></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr><a:defRPr sz="2000"/></a:lvl1pPr></p:bodyStyle><p:otherStyle><a:defPPr><a:defRPr lang="zh-CN"/></a:defPPr></p:otherStyle></p:txStyles></p:sldMaster>'
) % (PPT_A, PPT_R, PPT_P, PPT_FONT_LATIN, PPT_FONT_EA, PPT_FONT_LATIN, PPT_FONT_EA)
PPTX_LAYOUT = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<p:sldLayout xmlns:a="%s" xmlns:r="%s" xmlns:p="%s" type="title" preserve="1"><p:cSld name="Title and Content"><p:spTree>'
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>'
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp>'
    '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Content Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp>'
    '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>'
) % (PPT_A, PPT_R, PPT_P)
PPTX_THEME = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<a:theme xmlns:a="%s" name="Office"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>'
    '<a:dk2><a:srgbClr val="1F2A44"/></a:dk2><a:lt2><a:srgbClr val="E8EEF7"/></a:lt2><a:accent1><a:srgbClr val="E8734A"/></a:accent1><a:accent2><a:srgbClr val="4A90E8"/></a:accent2>'
    '<a:accent3><a:srgbClr val="7FB77E"/></a:accent3><a:accent4><a:srgbClr val="F2C14E"/></a:accent4><a:accent5><a:srgbClr val="C084FC"/></a:accent5><a:accent6><a:srgbClr val="6BB7D6"/></a:accent6>'
    '<a:hlink><a:srgbClr val="4A90E8"/></a:hlink><a:folHlink><a:srgbClr val="9C7BD6"/></a:folHlink></a:clrScheme>'
    '<a:fontScheme name="Office"><a:majorFont><a:latin typeface="%s"/><a:ea typeface="%s"/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="%s"/><a:ea typeface="%s"/><a:cs typeface=""/></a:minorFont></a:fontScheme>'
    '<a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>'
    '<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>'
    '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>'
    '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>'
) % (PPT_A, PPT_FONT_LATIN, PPT_FONT_EA, PPT_FONT_LATIN, PPT_FONT_EA)


def write_pptx(path, content, workspace_dir=None):
    """Markdown 大纲 → .pptx：第一个一级标题是封面，之后每个标题一页。纯标准库 OOXML。"""
    slides = _pptx_plan(parse_markdown(content))
    n = len(slides)
    slide_parts, media, bullets, tables, images = [], [], 0, 0, 0
    for i, sl in enumerate(slides, 1):
        rels = []
        xml, page_media = _pptx_slide_xml(sl, i, rels, workspace_dir)
        slide_parts.append((xml, rels))
        media.extend(page_media)
        bullets += len(sl['items'])
        tables += len(sl['tables'])
        images += sum(1 for r in rels if r[1] == 'image')
    os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
    # 关系编号：rId1 母版，rId2…rId(1+n) 各页，再往后是版式、文档属性、主题、表格样式
    pres_rels = [('rId1', PPT_R + '/slideMaster', 'slideMasters/slideMaster1.xml')]
    pres_rels += [('rId%d' % (i + 1), PPT_R + '/slide', 'slides/slide%d.xml' % i) for i in range(1, n + 1)]
    extra = [('rId%d' % (n + 2), PPT_R + '/slideLayout', 'slideLayouts/slideLayout1.xml'),
             ('rId%d' % (n + 3), PPT_R + '/presProps', 'presProps.xml'),
             ('rId%d' % (n + 4), PPT_R + '/viewProps', 'viewProps.xml'),
             ('rId%d' % (n + 5), PPT_R + '/theme', 'theme/theme1.xml'),
             ('rId%d' % (n + 6), PPT_R + '/tableStyles', 'tableStyles.xml')]
    presentation = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                    '<p:presentation xmlns:a="%s" xmlns:r="%s" xmlns:p="%s" saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>'
                    '<p:sldIdLst>%s</p:sldIdLst><p:sldSz cx="%d" cy="%d"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>'
                    % (PPT_A, PPT_R, PPT_P, ''.join('<p:sldId id="%d" r:id="rId%d"/>' % (255 + i, i + 1) for i in range(1, n + 1)), PPT_SLIDE_W, PPT_SLIDE_H))
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="%s"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/>'
            '<Default Extension="jpg" ContentType="image/jpeg"/><Default Extension="gif" ContentType="image/gif"/><Default Extension="bmp" ContentType="image/bmp"/>'
            '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>'
            '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>'
            '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>'
            '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>'
            '<Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/>'
            '<Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/>'
            '<Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/>'
            '%s'
            '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
            '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>'
        ) % (CT_NS, ''.join('<Override PartName="/ppt/slides/slide%d.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' % i for i in range(1, n + 1))))
        z.writestr('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="%s"><Relationship Id="rId1" Type="%s/officeDocument" Target="ppt/presentation.xml"/>'
                   '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
                   '<Relationship Id="rId3" Type="%s/extended-properties" Target="docProps/app.xml"/></Relationships>' % (PKG_REL_NS, PKG_REL_OFFICE, PKG_REL_OFFICE))
        z.writestr('ppt/presentation.xml', presentation)
        z.writestr('ppt/_rels/presentation.xml.rels', rels_xml(pres_rels + extra))
        z.writestr('ppt/slideMasters/slideMaster1.xml', PPTX_MASTER)
        z.writestr('ppt/slideMasters/_rels/slideMaster1.xml.rels', rels_xml([('rId1', PPT_R + '/slideLayout', '../slideLayouts/slideLayout1.xml'), ('rId2', PPT_R + '/theme', '../theme/theme1.xml')]))
        z.writestr('ppt/slideLayouts/slideLayout1.xml', PPTX_LAYOUT)
        z.writestr('ppt/slideLayouts/_rels/slideLayout1.xml.rels', rels_xml([('rId1', PPT_R + '/slideMaster', '../slideMasters/slideMaster1.xml')]))
        z.writestr('ppt/theme/theme1.xml', PPTX_THEME)
        z.writestr('ppt/presProps.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentationPr xmlns:a="%s" xmlns:r="%s" xmlns:p="%s"/>' % (PPT_A, PPT_R, PPT_P))
        z.writestr('ppt/viewProps.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:viewPr xmlns:a="%s" xmlns:r="%s" xmlns:p="%s"><p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr><p:slideViewPr><p:cSldViewPr><p:cViewPr varScale="1"><p:scale><a:sx n="100" d="100"/><a:sy n="100" d="100"/></p:scale><p:origin x="0" y="0"/></p:cViewPr></p:cSldViewPr></p:slideViewPr><p:notesTextViewPr><p:cViewPr><p:scale><a:sx n="100" d="100"/><a:sy n="100" d="100"/></p:scale><p:origin x="0" y="0"/></p:cViewPr></p:notesTextViewPr><p:gridSpacing cx="72008" cy="72008"/></p:viewPr>' % (PPT_A, PPT_R, PPT_P))
        z.writestr('ppt/tableStyles.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:tblStyleLst xmlns:a="%s" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>' % PPT_A)
        for i, (xml, rels) in enumerate(slide_parts, 1):
            z.writestr('ppt/slides/slide%d.xml' % i, xml)
            if rels:
                z.writestr('ppt/slides/_rels/slide%d.xml.rels' % i, rels_xml([(rid, PPT_R + '/image', '../media/' + target.split('media/', 1)[1]) for rid, _t, target in rels]))
        for name, data in media:
            z.writestr('ppt/' + name, data)
        z.writestr('docProps/core.xml', core_props(slides[0]['title'] if slides else ''))
        z.writestr('docProps/app.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>CORAL</Application><PresentationFormat>宽屏</PresentationFormat><Slides>%d</Slides></Properties>' % n)
    return {'slides': n, 'bullets': bullets, 'tables': tables, 'images': images, 'title': slides[0]['title'] if slides else ''}


# ─── 写入：Markdown → PDF（.pdf）：办公软件 / PyMuPDF / 标准库三条路 ───────────────────────────────────────────────

PDF_PAGE_W, PDF_PAGE_H, PDF_MARGIN = 595.28, 841.89, 56.7
PDF_ENGINES = {'office': '办公软件（先生成 Word 再转成 PDF，版式最全）', 'pymupdf': 'PyMuPDF（快，中文字体内嵌）', 'builtin': '标准库（任何机器都能出，中文字体不内嵌、版式简单）'}


def _pdf_via_office(path, content, workspace_dir, exe):
    import shutil
    import subprocess
    import tempfile
    outdir = tempfile.mkdtemp(prefix='coral-pdf-')
    try:
        profile = os.path.join(outdir, 'profile')
        os.makedirs(profile, exist_ok=True)
        src = os.path.join(outdir, 'source.docx')
        write_docx(src, content, workspace_dir, 'report')
        r = subprocess.run([exe, '--headless', '--norestore', '--nolockcheck', '-env:UserInstallation=' + Path(profile).as_uri(),
                            '--convert-to', 'pdf', '--outdir', outdir, src], capture_output=True, timeout=90)
        made = os.path.join(outdir, 'source.pdf')
        if not os.path.exists(made):
            raise RuntimeError('办公软件没有转出 PDF（退出码 %s）' % r.returncode)
        os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
        shutil.move(made, path)
        return {'pages': _pdf_pages(path)}
    finally:
        shutil.rmtree(outdir, ignore_errors=True)


def _pdf_pages(path):
    try:
        import pypdf
        return len(pypdf.PdfReader(path).pages)
    except Exception:
        return None


def _md_inline_html(tokens):
    out = []
    for tok in tokens:
        kind = tok[0]
        if kind == 'text':
            out.append(html_mod.escape(tok[1]))
        elif kind == 'br':
            out.append('<br/>')
        elif kind in ('bold', 'italic'):
            out.append('<%s>%s</%s>' % ('b' if kind == 'bold' else 'i', _md_inline_html(tok[1]), 'b' if kind == 'bold' else 'i'))
        elif kind == 'strike':
            out.append('<s>%s</s>' % _md_inline_html(tok[1]))
        elif kind == 'code':
            out.append('<code>%s</code>' % html_mod.escape(tok[1]))
        elif kind == 'link':
            out.append('<a href="%s">%s</a>' % (html_mod.escape(str(tok[2])), _md_inline_html(tok[1])))
        elif kind == 'image':
            out.append('<img src="%s" alt="%s"/>' % (html_mod.escape(str(tok[2])), html_mod.escape(str(tok[1]))))
    return ''.join(out)


def _md_html(blocks):
    out = []
    for b in blocks:
        t = b['type']
        if t == 'heading':
            out.append('<h%d>%s</h%d>' % (min(6, b['level']), _md_inline_html(b['inl']), min(6, b['level'])))
        elif t == 'para':
            out.append('<p>%s</p>' % _md_inline_html(b['inl']))
        elif t == 'quote':
            out.append('<blockquote>%s</blockquote>' % ''.join('<p>%s</p>' % _md_inline_html(tk) for tk in b['paras']))
        elif t == 'hr':
            out.append('<hr/>')
        elif t == 'code':
            out.append('<pre>%s</pre>' % html_mod.escape('\n'.join(b['lines'])))
        elif t == 'image':
            out.append('<p><img src="%s" alt="%s"/></p>' % (html_mod.escape(str(b['src'])), html_mod.escape(str(b['alt']))))
        elif t == 'list':
            tag = 'ol' if b['items'] and b['items'][0]['ordered'] else 'ul'
            out.append('<%s>%s</%s>' % (tag, ''.join('<li>%s</li>' % _md_inline_html(it['inl']) for it in b['items']), tag))
        elif t == 'table':
            rows = b['rows']
            head = '<tr>%s</tr>' % ''.join('<th>%s</th>' % _md_inline_html(c) for c in rows[0]) if rows else ''
            body = ''.join('<tr>%s</tr>' % ''.join('<td>%s</td>' % _md_inline_html(c) for c in r) for r in rows[1:])
            out.append('<table>%s%s</table>' % (head, body))
    return '<html><body>%s</body></html>' % ''.join(out)


def _pdf_via_fitz(path, content, workspace_dir):
    import fitz
    html = _md_html(parse_markdown(content))
    css = ('body{font-family:sans-serif;font-size:10.5pt;line-height:1.5}h1{font-size:20pt;margin:0 0 10pt}h2{font-size:15pt;margin:14pt 0 6pt}h3,h4,h5,h6{font-size:12pt;margin:10pt 0 4pt}'
           'p{margin:0 0 6pt;text-indent:2em}li{text-indent:0}blockquote{margin:6pt 16pt;color:#555;font-style:italic}'
           'pre{font-family:monospace;font-size:9pt;background:#f3f3f3;padding:4pt;white-space:pre-wrap}table{border-collapse:collapse;margin:6pt 0}'
           'td,th{border:0.5pt solid #999;padding:3pt;font-size:9.5pt}th{background:#eee}img{max-width:100%}')
    archive = fitz.Archive(workspace_dir) if workspace_dir and os.path.isdir(workspace_dir) else None
    story = fitz.Story(html=html, user_css=css, archive=archive)
    writer = fitz.DocumentWriter(path)
    page_rect = fitz.paper_rect('a4')
    m = PDF_MARGIN
    where = fitz.Rect(m, m, page_rect.width - m, page_rect.height - m)
    more = 1
    while more:
        dev = writer.begin_page(page_rect)
        more, _filled = story.place(where)
        story.draw(dev)
        writer.end_page()
    writer.close()
    doc = fitz.open(path)
    n = doc.page_count
    for i, page in enumerate(doc):
        page.insert_text((page_rect.width / 2 - 18, page_rect.height - 30), '%d / %d' % (i + 1, n), fontname='helv', fontsize=9)
    doc.save(path, incremental=True, encryption=fitz.PDF_ENCRYPT_KEEP)
    doc.close()
    return {'pages': n}


# 标准库排版：A4、两厘米边距、宋体风格的内置中文 CID 字体（不内嵌）+ Helvetica
_HELV_WIDTHS = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
                1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 722, 667, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556,
                556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584]


def _pdf_text_width(text, size):
    w = 0.0
    for ch in text:
        o = ord(ch)
        if o > 0x2E7F:
            w += size
        elif 32 <= o <= 126:
            w += _HELV_WIDTHS[o - 32] * size / 1000
        else:
            w += size * 0.5
    return w


def _pdf_wrap(text, size, max_w):
    """按估算宽度折行：中文一字一格，西文按 Helvetica 的宽度。"""
    lines, cur, cur_w = [], '', 0.0
    for ch in text:
        o = ord(ch)
        w = size if o > 0x2E7F else (_HELV_WIDTHS[o - 32] * size / 1000 if 32 <= o <= 126 else size * 0.5)
        if cur and cur_w + w > max_w and ch not in '，。、；：）」』”’!?,.;:)':
            lines.append(cur)
            cur, cur_w = ('' if ch == ' ' else ch), (0 if ch == ' ' else w)
        else:
            cur += ch
            cur_w += w
    if cur:
        lines.append(cur)
    return lines or ['']


def _pdf_escape_latin(text):
    return ''.join('\\' + c if c in '()\\' else c for c in text)


class _PdfDoc:
    """最小可用的 PDF 写入器（标准库）：三套字体——Helvetica（西文）、宋体风格的内置 CID 字体（中文，不内嵌）、Courier（代码）。"""

    def __init__(self):
        self.pages, self.ops, self.y = [], [], None

    def new_page(self):
        self.ops = []
        self.pages.append(self.ops)
        self.y = PDF_PAGE_H - PDF_MARGIN

    def text(self, x, y, text, size, font='mix'):
        """一行文字：西文用 Helvetica、中文用 CID 字体，逐段摆过去。font: mix | latin | courier"""
        cx = x
        buf, cjk = '', None

        def flush(buf, cjk, cx):
            if not buf:
                return cx
            if font == 'courier':
                self.ops.append('BT /F3 %g Tf %g %g Td (%s) Tj ET' % (size, round(cx, 2), round(y, 2), _pdf_escape_latin(buf)))
            elif cjk:
                self.ops.append('BT /F2 %g Tf %g %g Td <%s> Tj ET' % (size, round(cx, 2), round(y, 2), ''.join('%04X' % ord(c) for c in buf)))
            else:
                self.ops.append('BT /F1 %g Tf %g %g Td (%s) Tj ET' % (size, round(cx, 2), round(y, 2), _pdf_escape_latin(buf.encode('cp1252', 'replace').decode('cp1252'))))
            return cx + _pdf_text_width(buf, size)

        for ch in text:
            o = ord(ch)
            is_cjk = o > 0x2E7F or (127 <= o <= 0x2E7F and font != 'courier')
            if cjk is None or is_cjk == cjk:
                buf += ch
                cjk = is_cjk
            else:
                cx = flush(buf, cjk, cx)
                buf, cjk = ch, is_cjk
        flush(buf, cjk, cx)

    def text_width(self, text, size):
        return _pdf_text_width(text, size)

    def line(self, x1, y1, x2, y2, gray=0.6, width=0.5):
        self.ops.append('%g %g m %g %g l %g G %g w S' % (x1, y1, x2, y2, gray, width))

    def ensure(self, height):
        if self.y - height < PDF_MARGIN:
            self.footer()
            self.new_page()

    def footer(self):
        n = len(self.pages)
        label = '第 %d 页 / 共 %d 页' % (n, n)   # 总页数在写文件时统一补
        self.ops.append('BT /F1 9 Tf %g %g Td (%d / ) Tj ET' % (PDF_PAGE_W / 2 - 14, 30, n))
        self.ops.insert(0, 'q')
        self.ops.append('Q')

    def save(self, path):
        n = len(self.pages)
        objs = []
        objs.append('<< /Type /Catalog /Pages 2 0 R >>')
        objs.append('<< /Type /Pages /Kids [%s] /Count %d >>' % (' '.join('%d 0 R' % (8 + 2 * i) for i in range(n)), n))
        objs.append('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')
        objs.append('<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [5 0 R] >>')
        objs.append('<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /FontDescriptor 6 0 R /DW 1000 >>')
        objs.append('<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [-25 -254 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 737 /StemV 80 >>')
        objs.append('<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>')
        for i, ops in enumerate(self.pages):
            objs.append('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %g %g] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 7 0 R >> >> /Contents %d 0 R >>' % (PDF_PAGE_W, PDF_PAGE_H, 9 + 2 * i))
            body = '\n'.join(ops).replace('(%d / ) Tj' % (i + 1), '(%d / %d) Tj' % (i + 1, n)).encode('cp1252', 'replace').decode('cp1252').encode('latin-1')
            objs.append(None if False else ('<< /Length %d >>\nstream\n%s\nendstream' % (len(body), body.decode('latin-1'))))
        out = [b'%PDF-1.4\n%\xe2\xe3\xcf\xd3\n']
        offsets = []
        for i, o in enumerate(objs, 1):
            offsets.append(sum(len(x) for x in out))
            out.append(('%d 0 obj\n' % i).encode() + o.encode('latin-1') + b'\nendobj\n')
        xref_at = sum(len(x) for x in out)
        out.append(('xref\n0 %d\n0000000000 65535 f \n' % (len(objs) + 1)).encode() + ''.join('%010d 00000 n \n' % off for off in offsets).encode())
        out.append(('trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n' % (len(objs) + 1, xref_at)).encode())
        with open(path, 'wb') as f:
            f.write(b''.join(out))
        return n


def _pdf_via_stdlib(path, content, workspace_dir=None):
    blocks = parse_markdown(content)
    doc = _PdfDoc()
    doc.new_page()
    left, right = PDF_MARGIN, PDF_PAGE_W - PDF_MARGIN
    width = right - left
    for b in blocks:
        t = b['type']
        if t == 'heading':
            size = {1: 18, 2: 14}.get(b['level'], 12)
            doc.ensure(size * 3.2)
            doc.y -= size * 1.2  # 标题上方留白，别压在上一段的字上
            doc.text(left, doc.y, tokens_text(b['inl']), size)
            doc.y -= size * 1.5
        elif t == 'para':
            lines = _pdf_wrap(tokens_text(b['inl']), 10.5, width - 21)
            for k, line in enumerate(lines):
                doc.ensure(16)
                doc.y -= 16
                doc.text(left + (21 if k == 0 else 0), doc.y, line, 10.5)
            doc.y -= 5
        elif t == 'list':
            for it in b['items']:
                text = ('%s. ' % it['number'] if it['ordered'] else '• ') + tokens_text(it['inl'])
                indent = left + 18 * min(it['level'], 4)
                for k, line in enumerate(_pdf_wrap(text, 10.5, width - (indent - left) - 4)):
                    doc.ensure(16)
                    doc.y -= 16
                    doc.text(indent + (12 if k else 0), doc.y, line, 10.5)
            doc.y -= 4
        elif t == 'quote':
            for tokens in b['paras']:
                for line in _pdf_wrap(tokens_text(tokens), 10.5, width - 36):
                    doc.ensure(16)
                    doc.y -= 16
                    doc.text(left + 18, doc.y, line, 10.5)
            doc.y -= 4
        elif t == 'code':
            for line in b['lines']:
                for piece in _pdf_wrap(line or ' ', 9, width - 12):
                    doc.ensure(12)
                    doc.y -= 12
                    doc.text(left + 6, doc.y, piece, 9, font='courier')
            doc.y -= 6
        elif t == 'hr':
            doc.ensure(14)
            doc.y -= 8
            doc.line(left, doc.y, right, doc.y)
            doc.y -= 6
        elif t == 'image':
            doc.ensure(16)
            doc.y -= 16
            doc.text(left, doc.y, '[图片：%s]' % b['alt'], 10.5)
        elif t == 'table':
            rows = [[tokens_text(c) for c in r] for r in b['rows']]
            if rows:
                _pdf_table(doc, rows, left, width)
    for ops in doc.pages:
        if not any('/F1 9 Tf' in op for op in ops):
            doc.ops = ops
            doc.footer()
    doc.save(path)
    return {'pages': len(doc.pages)}


def _pdf_table(doc, rows, left, width):
    n_cols = max(len(r) for r in rows)
    rows = [r + [''] * (n_cols - len(r)) for r in rows]
    weights = []
    for c in range(n_cols):
        longest = max(len(r[c]) for r in rows)
        weights.append(max(4, min(40, longest + 2)))
    unit = width / sum(weights)
    sizes = 9.5
    col_w = [max(54, w * unit) for w in weights]
    scale = width / sum(col_w)
    col_w = [w * scale for w in col_w]
    wrapped = [[_pdf_wrap(cell, sizes, col_w[i] - 6) for i, cell in enumerate(r)] for r in rows]
    for ri, r in enumerate(wrapped):
        row_h = max(len(lines) for lines in r) * 12 + 6
        if doc.y - row_h < PDF_MARGIN:
            doc.footer()
            doc.new_page()
            if ri > 0:
                r = wrapped[0]
                _pdf_row(doc, r, col_w, left, sizes, True)
        _pdf_row(doc, r, col_w, left, sizes, ri == 0)
    doc.y -= 10


def _pdf_row(doc, lines_per_cell, col_w, left, sizes, header):
    row_h = max(len(lines) for lines in lines_per_cell) * 12 + 6
    top = doc.y
    x = left
    for lines, w in zip(lines_per_cell, col_w):
        yy = top - 12
        for line in lines:
            doc.text(x + 3, yy, line, sizes)
            yy -= 12
        doc.line(x, top, x, top - row_h)
        x += w
    doc.line(x, top, x, top - row_h)
    doc.line(left, top, x, top)
    doc.line(left, top - row_h, x, top - row_h)
    doc.y = top - row_h


def write_pdf(path, content, workspace_dir=None, engine='auto'):
    """Markdown → PDF。auto：有办公软件就先用它（版式最全），否则装了 PyMuPDF 就用它，都没有就用标准库自己排。"""
    errors = []
    order = ['office', 'pymupdf', 'builtin'] if engine == 'auto' else [engine]
    if engine not in ('auto', 'office', 'pymupdf', 'builtin'):
        raise ValueError('engine 只认 auto / office / pymupdf / builtin。')
    for name in order:
        try:
            if name == 'office':
                exe = (os.environ.get('CORAL_SOFFICE_PATH') or '').strip()
                if not exe or exe.lower() == 'off' or not os.path.exists(exe):
                    raise RuntimeError('本机没找到能转换的办公软件')
                stats = _pdf_via_office(path, content, workspace_dir, exe)
            elif name == 'pymupdf':
                stats = _pdf_via_fitz(path, content, workspace_dir)
            else:
                stats = _pdf_via_stdlib(path, content, workspace_dir)
            text_chars = None
            try:
                import pypdf
                reader = pypdf.PdfReader(path)
                text_chars = sum(len(page.extract_text() or '') for page in reader.pages[:2])
            except Exception:
                pass
            return dict(stats, engine=name, engineLabel=PDF_ENGINES[name], textChars=text_chars, fallbacks=errors)
        except ImportError:
            errors.append('%s：这台机器上没有' % name)
        except Exception as e:
            errors.append('%s：%s' % (name, str(e)[:160]))
            if name == order[-1]:
                raise ValueError('PDF 没有生成（%s）' % '；'.join(errors))
    raise RuntimeError('PDF 没有生成（%s）' % '；'.join(errors))


# ─── 写入：文本文件的编码与换行选项 ───────────────────────────────────────────────────────────────────────────────

TEXT_ENCODINGS = ('utf-8', 'utf-8-sig', 'gb18030')
TEXT_NEWLINES = ('lf', 'crlf')


def write_text(path, content, encoding='utf-8', newline='lf'):
    """按指定编码和换行写文本：编码 utf-8 / utf-8-sig（带 BOM，记事本和 Excel 认）/ gb18030（给老系统）；换行 lf / crlf。"""
    if encoding not in TEXT_ENCODINGS:
        raise ValueError('encoding 只认 %s。' % ' / '.join(TEXT_ENCODINGS))
    if newline not in TEXT_NEWLINES:
        raise ValueError('newline 只认 %s。' % ' / '.join(TEXT_NEWLINES))
    normalized = content.replace('\r\n', '\n').replace('\r', '\n')
    if newline == 'crlf':
        normalized = normalized.replace('\n', '\r\n')
    raw = normalized.encode(encoding)
    os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
    with open(path, 'wb') as f:
        f.write(raw)
    return {'bytes': len(raw), 'encoding': encoding, 'newline': newline, 'bom': raw.startswith(b'\xef\xbb\xbf'), 'lines': normalized.count('\n') + (0 if normalized.endswith('\n') or not normalized else 1)}



# ─── 入口 ─────────────────────────────────────────────────────────────────

def main():
    data = json.loads(sys.stdin.buffer.read().decode('utf-8'))
    mode = data.get('mode', 'read')
    try:
        if mode == 'read':
            out = dict(read_any(data['path'], data.get('options') or {}))
            out['ok'] = True
        elif mode == 'write':
            stats = write_docx(data['path'], data.get('content') or '', data.get('workspaceDir'), data.get('template') or 'default', data.get('styles'))
            out = dict(stats)
            out['ok'] = True
        elif mode == 'write_xlsx':
            out = dict(write_xlsx(data['path'], data.get('content') or ''))
            out['ok'] = True
        elif mode == 'write_csv':
            out = dict(write_csv(data['path'], data.get('content') or ''))
            out['ok'] = True
        elif mode == 'write_pptx':
            out = dict(write_pptx(data['path'], data.get('content') or '', data.get('workspaceDir')))
            out['ok'] = True
        elif mode == 'write_pdf':
            out = dict(write_pdf(data['path'], data.get('content') or '', data.get('workspaceDir'), data.get('engine') or 'auto'))
            out['ok'] = True
        elif mode == 'write_text':
            out = dict(write_text(data['path'], data.get('content') or '', data.get('encoding') or 'utf-8', data.get('newline') or 'lf'))
            out['ok'] = True
        elif mode == 'read_pdf_bytes':
            # 网页上抓到的 PDF：字节用 base64 送进来（http_fetch 不落盘），在内存里提取文字层
            import base64
            out = dict(extract_pdf(base64.b64decode(data.get('data_b64') or ''), data.get('options') or {}))
            out['ok'] = True
        else:
            out = {'ok': False, 'error': '未知 mode: %s' % mode}
    except FileNotFoundError:
        out = {'ok': False, 'error': '文件不存在: %s' % data.get('path')}
    except zipfile.BadZipFile:
        out = {'ok': False, 'error': '不是有效的 Office 文件（zip 结构损坏，或扩展名不对）'}
    except KeyError as e:
        out = {'ok': False, 'error': '文件缺少必需部件: %s' % e}
    except ValueError as e:
        out = {'ok': False, 'error': str(e)}
    except (ET.ParseError, OSError, struct.error) as e:
        out = {'ok': False, 'error': '解析失败: %s' % e}
    sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode('utf-8'))


if __name__ == '__main__':
    main()
