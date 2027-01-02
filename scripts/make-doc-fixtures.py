#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
make-doc-fixtures.py — 生成文档读写测试用的样本文件。纯标准库，可重复运行，输出逐字节确定
（zip 成员时间戳固定为 2020-01-01）。

    python scripts/make-doc-fixtures.py <输出目录>

样本不提交进仓库（公开仓库的体检规则不许提交 .docx / .pdf，.gitignore 也忽略 *.docx）：测试、基准脚本
（scripts/bench-docs.mts）和冒烟脚本（scripts/smoke.mjs）都在启动时把样本现生成到各自的临时目录。

样本故意做成"真软件会写出来的样子"：Word 的样式编号是数字（"1" 叫 heading 1）、列表既有段落级
编号也有样式级编号、Excel 有共享字符串 / 日期格式 / 公式带缓存值 / 合并单元格 / 隐藏 sheet。
不依赖 python-docx / openpyxl：那两台机器上不一定装着，测试要在干净环境里也能跑。
"""
import os
import struct
import sys
import zipfile
import zlib
from datetime import datetime, timedelta

FIXED_TIME = (2020, 1, 1, 0, 0, 0)

W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships'
CT = 'http://schemas.openxmlformats.org/package/2006/content-types'
WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'
XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'


def rel(id_, type_, target, mode=None):
    return '<Relationship Id="%s" Type="%s" Target="%s"%s/>' % (id_, type_, target, ' TargetMode="%s"' % mode if mode else '')


def write_zip(path, parts):
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as z:
        for name, data in parts:
            info = zipfile.ZipInfo(name, date_time=FIXED_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            z.writestr(info, data)


def tiny_png(width=4, height=4):
    raw = b''.join(b'\x00' + b'\x3c\x7a\xc8' * width for _ in range(height))

    def chunk(tag, body):
        return struct.pack('>I', len(body)) + tag + body + struct.pack('>I', zlib.crc32(tag + body) & 0xffffffff)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b''))


# ─── Word ─────────────────────────────────────────────────────────────────

def docx_parts():
    t = lambda s: '<w:t xml:space="preserve">%s</w:t>' % s
    para = lambda runs, ppr='': '<w:p>%s%s</w:p>' % ('<w:pPr>%s</w:pPr>' % ppr if ppr else '', runs)
    run = lambda text, rpr='': '<w:r>%s%s</w:r>' % ('<w:rPr>%s</w:rPr>' % rpr if rpr else '', t(text))
    numbered = lambda num_id, ilvl, text: para(run(text), '<w:numPr><w:ilvl w:val="%d"/><w:numId w:val="%d"/></w:numPr>' % (ilvl, num_id))
    cell = lambda text, tcpr='': '<w:tc>%s%s</w:tc>' % ('<w:tcPr>%s</w:tcPr>' % tcpr if tcpr else '', para(run(text)))
    drawing = ('<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:a="%s" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">'
               '<wp:extent cx="152400" cy="152400"/>'
               '<wp:docPr id="1" name="Picture 1"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>'
               '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
               '<pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="image1.png"/>'
               '<pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId8"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'
               '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="152400" cy="152400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>'
               '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>') % A
    body = ''.join([
        para(run('2026 年第四季度经营简报'), '<w:pStyle w:val="1"/>'),
        para(run('本季度营收 ') + run('增长 12%', '<w:b/>') + run('，详见 ')
             + '<w:hyperlink r:id="rId9" w:history="1"><w:r><w:t>数据来源</w:t></w:r></w:hyperlink>' + run('。')),
        para(run('重点地区', '<w:i/>'), '<w:pStyle w:val="2"/>'),
        para(run('展望'), '<w:pStyle w:val="a7"/>'),          # 样式名叫 heading 3，但没有大纲级别：只能靠名字认
        para(run('自定义小节'), '<w:pStyle w:val="a8"/>'),    # 自定义样式名，只设了大纲级别：只能靠大纲级别认
        para(run('华东：增长最快'), '<w:pStyle w:val="a5"/>'),
        numbered(1, 0, '华南：持平'),
        numbered(1, 1, '深圳：略降'),
        numbered(2, 0, '巩固存量'),
        numbered(2, 1, '续约'),
        numbered(2, 0, '拓展增量'),
        numbered(3, 0, '第三项起数'),
        '<w:p/>',
        para(run('表格：')),
        '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr>'
        '<w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid>'
        '<w:tr>' + cell('地区', '<w:shd w:val="clear" w:fill="D9E2F3"/>') + cell('营收（万元）') + cell('同比') + '</w:tr>'
        '<w:tr>' + cell('华东') + cell('520') + cell('+12%') + '</w:tr>'
        '<w:tr>' + cell('华南') + cell('') + cell('待核') + '</w:tr>'  # 中间一格是空的：老版 .doc 里要靠段落属性才分得清"空单元格"和"行尾"
        '<w:tr>' + cell('合计', '<w:gridSpan w:val="2"/>') + cell('980') + '</w:tr>'
        '</w:tbl>',
        para('<w:commentRangeStart w:id="0"/>' + run('需要核对的数字') + '<w:commentRangeEnd w:id="0"/>'
             '<w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="0"/></w:r>'
             + run('带脚注的句子') + '<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="1"/></w:r>'),
        para('<w:ins w:id="90" w:author="张三" w:date="2026-12-01T00:00:00Z"><w:r><w:t>（已插入的内容）</w:t></w:r></w:ins>'
             '<w:del w:id="91" w:author="张三" w:date="2026-12-01T00:00:00Z"><w:r><w:delText>被删掉的话</w:delText></w:r></w:del>'),
        para(run('  indented = True'), '<w:pStyle w:val="a9"/>'),
        para(run('def f():'), '<w:pStyle w:val="a9"/>'),
        para(drawing),
        '<w:sectPr><w:headerReference w:type="default" r:id="rId3"/><w:footerReference w:type="default" r:id="rId4"/>'
        '<w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="851" w:footer="992" w:gutter="0"/></w:sectPr>',
    ])
    lvl = lambda ilvl, fmt, text, extra='': (
        '<w:lvl w:ilvl="%d"><w:start w:val="1"/><w:numFmt w:val="%s"/><w:lvlText w:val="%s"/><w:lvlJc w:val="left"/>'
        '<w:pPr><w:ind w:left="%d" w:hanging="360"/></w:pPr>%s</w:lvl>') % (ilvl, fmt, text, 720 * (ilvl + 1), extra)
    return [
        ('[Content_Types].xml', XML_HEAD + (
            '<Types xmlns="%s"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>'
            '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
            '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
            '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>'
            '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>'
            '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>'
            '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>'
            '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>'
            '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>'
            '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
            '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>') % CT),
        ('_rels/.rels', XML_HEAD + '<Relationships xmlns="%s">%s%s%s</Relationships>' % (
            PKG_REL,
            rel('rId1', R + '/officeDocument', 'word/document.xml'),
            rel('rId2', PKG_REL + '/metadata/core-properties', 'docProps/core.xml'),
            rel('rId3', R + '/extended-properties', 'docProps/app.xml'))),
        ('word/document.xml', XML_HEAD + '<w:document xmlns:w="%s" xmlns:r="%s" xmlns:wp="%s"><w:body>%s</w:body></w:document>' % (W, R, WP, body)),
        ('word/_rels/document.xml.rels', XML_HEAD + '<Relationships xmlns="%s">%s</Relationships>' % (PKG_REL, ''.join([
            rel('rId1', R + '/styles', 'styles.xml'), rel('rId2', R + '/numbering', 'numbering.xml'),
            rel('rId3', R + '/header', 'header1.xml'), rel('rId4', R + '/footer', 'footer1.xml'),
            rel('rId5', R + '/footnotes', 'footnotes.xml'), rel('rId6', R + '/comments', 'comments.xml'),
            rel('rId7', R + '/settings', 'settings.xml'), rel('rId8', R + '/image', 'media/image1.png'),
            rel('rId9', R + '/hyperlink', 'https://example.com/source', 'External')]))),
        ('word/styles.xml', XML_HEAD + (
            '<w:styles xmlns:w="%s"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="宋体"/><w:sz w:val="24"/></w:rPr></w:rPrDefault>'
            '<w:pPrDefault><w:pPr/></w:pPrDefault></w:docDefaults>'
            '<w:style w:type="paragraph" w:default="1" w:styleId="a"><w:name w:val="Normal"/><w:qFormat/></w:style>'
            '<w:style w:type="paragraph" w:styleId="1"><w:name w:val="heading 1"/><w:basedOn w:val="a"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>'
            '<w:style w:type="paragraph" w:styleId="2"><w:name w:val="heading 2"/><w:basedOn w:val="a"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>'
            '<w:style w:type="paragraph" w:styleId="a5"><w:name w:val="List Bullet"/><w:basedOn w:val="a"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>'
            '<w:style w:type="paragraph" w:styleId="a9"><w:name w:val="Code Block"/><w:basedOn w:val="a"/><w:rPr><w:rFonts w:ascii="Consolas"/><w:sz w:val="20"/></w:rPr></w:style>'
            '<w:style w:type="paragraph" w:styleId="a7"><w:name w:val="heading 3"/><w:basedOn w:val="a"/><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style>'
            '<w:style w:type="paragraph" w:styleId="a8"><w:name w:val="小节标题"/><w:basedOn w:val="a"/><w:pPr><w:outlineLvl w:val="2"/></w:pPr></w:style>'
            '<w:style w:type="paragraph" w:styleId="FootnoteText"><w:name w:val="footnote text"/><w:basedOn w:val="a"/></w:style>'
            '<w:style w:type="paragraph" w:styleId="CommentText"><w:name w:val="annotation text"/><w:basedOn w:val="a"/></w:style>'
            '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders>'
            '<w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/>'
            '<w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders></w:tblPr></w:style></w:styles>') % W),
        ('word/numbering.xml', XML_HEAD + (
            '<w:numbering xmlns:w="%s">'
            '<w:abstractNum w:abstractNumId="0">%s%s</w:abstractNum>'
            '<w:abstractNum w:abstractNumId="1">%s%s</w:abstractNum>'
            '<w:abstractNum w:abstractNumId="2">%s</w:abstractNum>'
            '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'
            '<w:num w:numId="3"><w:abstractNumId w:val="2"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="3"/></w:lvlOverride></w:num></w:numbering>') % (
            W, lvl(0, 'bullet', '•'), lvl(1, 'bullet', '◦'), lvl(0, 'decimal', '%1.'), lvl(1, 'lowerLetter', '%2)'), lvl(0, 'chineseCounting', '%1、'))),
        ('word/header1.xml', XML_HEAD + '<w:hdr xmlns:w="%s"><w:p><w:r><w:t>内部资料</w:t></w:r></w:p></w:hdr>' % W),
        ('word/footer1.xml', XML_HEAD + (
            '<w:ftr xmlns:w="%s"><w:p><w:r><w:t xml:space="preserve">第 </w:t></w:r><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple>'
            '<w:r><w:t xml:space="preserve"> 页</w:t></w:r></w:p></w:ftr>') % W),
        ('word/footnotes.xml', XML_HEAD + (
            '<w:footnotes xmlns:w="%s"><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>'
            '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>'
            '<w:footnote w:id="1"><w:p><w:pPr><w:pStyle w:val="FootnoteText"/></w:pPr><w:r><w:footnoteRef/></w:r>'
            '<w:r><w:t xml:space="preserve"> 数据口径见附注</w:t></w:r></w:p></w:footnote></w:footnotes>') % W),
        ('word/comments.xml', XML_HEAD + (
            '<w:comments xmlns:w="%s"><w:comment w:id="0" w:author="李四" w:date="2026-12-02T00:00:00Z" w:initials="李">'
            '<w:p><w:pPr><w:pStyle w:val="CommentText"/></w:pPr><w:r><w:annotationRef/></w:r><w:r><w:t>这个数字请再核对一次</w:t></w:r></w:p>'
            '</w:comment></w:comments>') % W),
        ('word/settings.xml', XML_HEAD + '<w:settings xmlns:w="%s"><w:compat/></w:settings>' % W),
        ('word/media/image1.png', tiny_png()),
        ('docProps/core.xml', XML_HEAD + (
            '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>简报</dc:title></cp:coreProperties>')),
        ('docProps/app.xml', XML_HEAD + (
            '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Fixture</Application></Properties>')),
    ]


# ─── Excel ────────────────────────────────────────────────────────────────

def xlsx_parts():
    shared = ['门店', '营收', '日期', '城东店', '说明', '富文本单元格']
    sst = XML_HEAD + '<sst xmlns="%s" count="6" uniqueCount="6">%s</sst>' % (S, ''.join(
        ('<si><r><t>富文本</t></r><r><t>单元格</t></r></si>' if s == '富文本单元格' else '<si><t>%s</t></si>' % s) for s in shared))
    sheet1 = XML_HEAD + (
        '<worksheet xmlns="%s"><dimension ref="A1:D5"/><sheetData>'
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>5</v></c></row>'
        '<row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2"><v>128.5</v></c><c r="C2" s="1"><v>46357.5</v></c><c r="D2"><f>B2*2</f><v>257</v></c></row>'
        '<row r="3"><c r="A3" t="inlineStr"><is><t>内联文字</t></is></c><c r="B3" t="b"><v>1</v></c><c r="C3" t="e"><v>#DIV/0!</v></c><c r="D3"><v>42</v></c></row>'
        '<row r="5"><c r="A5" t="s"><v>4</v></c></row>'
        '</sheetData><mergeCells count="1"><mergeCell ref="A5:B5"/></mergeCells></worksheet>') % S
    sheet2 = XML_HEAD + (
        '<worksheet xmlns="%s"><sheetData><row r="1"><c r="A1" t="s"><v>3</v></c><c r="B1"><v>-7</v></c></row></sheetData></worksheet>') % S
    styles = XML_HEAD + (
        '<styleSheet xmlns="%s"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd hh:mm"/></numFmts>'
        '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill>'
        '<fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
        '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>'
        '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>') % S
    workbook = XML_HEAD + (
        '<workbook xmlns="%s" xmlns:r="%s"><workbookPr/><sheets><sheet name="销售" sheetId="1" r:id="rId1"/>'
        '<sheet name="隐藏表" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>') % (S, R)
    return [
        ('[Content_Types].xml', XML_HEAD + (
            '<Types xmlns="%s"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
            '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
            '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
            '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
            '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>'
            '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>') % CT),
        ('_rels/.rels', XML_HEAD + '<Relationships xmlns="%s">%s%s</Relationships>' % (
            PKG_REL, rel('rId1', R + '/officeDocument', 'xl/workbook.xml'),
            rel('rId2', PKG_REL + '/metadata/core-properties', 'docProps/core.xml'))),
        ('xl/workbook.xml', workbook),
        ('xl/_rels/workbook.xml.rels', XML_HEAD + '<Relationships xmlns="%s">%s</Relationships>' % (PKG_REL, ''.join([
            rel('rId1', R + '/worksheet', 'worksheets/sheet1.xml'), rel('rId2', R + '/worksheet', 'worksheets/sheet2.xml'),
            rel('rId3', R + '/styles', 'styles.xml'), rel('rId4', R + '/sharedStrings', 'sharedStrings.xml')]))),
        ('xl/worksheets/sheet1.xml', sheet1),
        ('xl/worksheets/sheet2.xml', sheet2),
        ('xl/styles.xml', styles),
        ('xl/sharedStrings.xml', sst),
        ('docProps/core.xml', XML_HEAD + (
            '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>销售</dc:title></cp:coreProperties>')),
    ]


# ─── PowerPoint ───────────────────────────────────────────────────────────

def pptx_parts():
    a_p = lambda text, ppr='': '<a:p>%s<a:r><a:rPr lang="zh-CN"/><a:t>%s</a:t></a:r></a:p>' % ('<a:pPr>%s</a:pPr>' % ppr if ppr else '', text)
    sp = lambda id_, name, ph, body: (
        '<p:sp><p:nvSpPr><p:cNvPr id="%d" name="%s"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph %s/></p:nvPr></p:nvSpPr>'
        '<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>%s</p:txBody></p:sp>') % (id_, name, ph, body)
    tc = lambda text: '<a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>%s</a:t></a:r></a:p></a:txBody></a:tc>' % text
    table = ('<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="Table 1"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/>'
             '</p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></p:xfrm>'
             '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="0"/>'
             '<a:gridCol w="0"/></a:tblGrid><a:tr h="0">%s%s</a:tr><a:tr h="0">%s%s</a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>') % (
                 tc('指标'), tc('值'), tc('完成率'), tc('100%'))
    slide1 = XML_HEAD + (
        '<p:sld xmlns:a="%s" xmlns:r="%s" xmlns:p="%s"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
        '<p:grpSpPr/>%s%s%s</p:spTree></p:cSld></p:sld>') % (
            A, R, P,
            sp(2, 'Title 1', 'type="title"', a_p('第三季度回顾')),
            sp(3, 'Content 1', 'type="obj"', a_p('营收创新高', '<a:buChar char="•"/>') + a_p('没有项目符号的一行')),
            table)
    slide2 = XML_HEAD + (
        '<p:sld xmlns:a="%s" xmlns:r="%s" xmlns:p="%s"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
        '<p:grpSpPr/>%s%s</p:spTree></p:cSld></p:sld>') % (
            A, R, P, sp(2, 'Title 1', 'type="title"', a_p('下一步')), sp(3, 'Content 1', 'type="obj"', a_p('推进二期')))
    notes = XML_HEAD + (
        '<p:notesSlide xmlns:a="%s" xmlns:r="%s" xmlns:p="%s"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/>'
        '</p:nvGrpSpPr><p:grpSpPr/>%s</p:spTree></p:cSld></p:notesSlide>') % (
            A, R, P, sp(2, 'Notes 1', 'type="body"', a_p('这是备注内容')))
    return [
        ('[Content_Types].xml', XML_HEAD + (
            '<Types xmlns="%s"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>'
            '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
            '<Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
            '<Override PartName="/ppt/notesSlides/notesSlide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>'
            '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>') % CT),
        ('_rels/.rels', XML_HEAD + '<Relationships xmlns="%s">%s%s</Relationships>' % (
            PKG_REL, rel('rId1', R + '/officeDocument', 'ppt/presentation.xml'),
            rel('rId2', PKG_REL + '/metadata/core-properties', 'docProps/core.xml'))),
        ('ppt/presentation.xml', XML_HEAD + (
            '<p:presentation xmlns:a="%s" xmlns:r="%s" xmlns:p="%s"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/>'
            '</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>') % (A, R, P)),
        ('ppt/_rels/presentation.xml.rels', XML_HEAD + '<Relationships xmlns="%s">%s%s</Relationships>' % (
            PKG_REL, rel('rId1', R + '/slide', 'slides/slide1.xml'), rel('rId2', R + '/slide', 'slides/slide2.xml'))),
        ('ppt/slides/slide1.xml', slide1),
        ('ppt/slides/slide2.xml', slide2),
        ('ppt/slides/_rels/slide2.xml.rels', XML_HEAD + '<Relationships xmlns="%s">%s</Relationships>' % (
            PKG_REL, rel('rId1', R + '/notesSlide', '../notesSlides/notesSlide1.xml'))),
        ('ppt/notesSlides/notesSlide1.xml', notes),
        ('docProps/core.xml', XML_HEAD + (
            '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>回顾</dc:title></cp:coreProperties>')),
    ]


# ─── 其它 ─────────────────────────────────────────────────────────────────

MINI_PDF = (b'%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n'
            b'3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n')


def text_pdf():
    """三页、带文字层的 PDF（标准字体 Helvetica / WinAnsi，内容流不压缩）：前两页有英文，第三页没有任何文字（像扫描件或空白页）。
    交叉引用表的偏移量按实际字节算，pypdf / PyMuPDF / 浏览器都能打开。"""
    pages = [
        [b'BT /F1 18 Tf 72 740 Td (Quarterly Report) Tj ET',
         b'BT /F1 12 Tf 72 700 Td (Total revenue for the quarter was 1,234,567 USD.) Tj ET',
         b'BT /F1 12 Tf 72 680 Td (The northern region grew by 12.5 percent.) Tj ET',
         b'BT /F1 12 Tf 72 660 Td (Caf\xe9 r\xe9sum\xe9: five stores, one closure.) Tj ET'],
        [b'BT /F1 14 Tf 72 740 Td (Appendix A: data sources) Tj ET',
         b'BT /F1 12 Tf 72 710 Td (Source: internal records, 2026.) Tj ET'],
        [],
    ]
    kids = ' '.join('%d 0 R' % (4 + 2 * i) for i in range(len(pages)))
    objs = [
        b'<< /Type /Catalog /Pages 2 0 R >>',
        ('<< /Type /Pages /Kids [%s] /Count %d >>' % (kids, len(pages))).encode('latin-1'),
        b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    ]
    for i, lines in enumerate(pages):
        content = b'\n'.join(lines)
        objs.append(('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents %d 0 R >>'
                     % (5 + 2 * i)).encode('latin-1'))
        objs.append(b'<< /Length %d >>\nstream\n' % len(content) + content + b'\nendstream')
    out = bytearray(b'%PDF-1.4\n%\xe2\xe3\xcf\xd3\n')
    offsets = []
    for i, body in enumerate(objs, 1):
        offsets.append(len(out))
        out += b'%d 0 obj\n' % i + body + b'\nendobj\n'
    xref = len(out)
    out += b'xref\n0 %d\n0000000000 65535 f \n' % (len(objs) + 1)
    for off in offsets:
        out += b'%010d 00000 n \n' % off
    out += b'trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n' % (len(objs) + 1, xref)
    return bytes(out)


def _col_letter(idx):
    s = ''
    n = idx + 1
    while n > 0:
        n, rem = divmod(n - 1, 26)
        s = chr(65 + rem) + s
    return s


def minimal_cfb_header():
    """结构字段合规的 OLE 复合文档文件头（MS-CFB）：签名、字节序 0xFFFE、扇区 512 / 小扇区 64、1 个 FAT 扇区。后面没有数据。"""
    b = bytearray(512)
    b[0:8] = bytes.fromhex('d0cf11e0a1b11ae1')
    struct.pack_into('<HHH', b, 28, 0xFFFE, 9, 6)
    struct.pack_into('<II', b, 44, 1, 0)
    return bytes(b)


def _dir_entry(name, kind, color, left, right, child, start, size):
    e = bytearray(128)
    raw = name.encode('utf-16-le') + b'\0\0'
    e[0:len(raw)] = raw
    struct.pack_into('<H', e, 64, len(raw))
    e[66] = kind
    e[67] = color
    struct.pack_into('<III', e, 68, left, right, child)
    struct.pack_into('<I', e, 116, start)
    struct.pack_into('<Q', e, 120, size)
    return bytes(e)


def minimal_cfb(streams, single=None):
    """把若干条流包成最小的 OLE 复合文档（MS-CFB v3，512 字节扇区）：1 个 FAT 扇区、1 个目录扇区、每条流的扇区。
    流凑够 4096 字节以上，就不走小流（mini stream），省掉一套小 FAT。老版 Office 文件都是这个外壳。
    用法：minimal_cfb([(流名, 字节), …])；旧的 minimal_cfb(流名, 字节) 也还认。"""
    if isinstance(streams, str):
        streams = [(streams, single)]
    SECTOR = 512
    padded = []
    for name, raw in streams:
        raw = bytes(raw) + bytes(-len(raw) % SECTOR)
        n = max(8, len(raw) // SECTOR)  # 至少 4096 字节
        padded.append((name, raw.ljust(n * SECTOR, b'\0')))
    # 扇区布局：0 是 FAT、1 是目录，然后一条流接一条流
    fat, starts, nxt = [0xFFFFFFFD, 0xFFFFFFFE], [], 2
    for _name, raw in padded:
        n = len(raw) // SECTOR
        starts.append(nxt)
        fat += list(range(nxt + 1, nxt + n)) + [0xFFFFFFFE]
        nxt += n
    assert len(fat) <= SECTOR // 4, '一个 FAT 扇区放不下这么多流'
    fat += [0xFFFFFFFF] * (SECTOR // 4 - len(fat))
    directory = _dir_entry('Root Entry', 5, 1, 0xFFFFFFFF, 0xFFFFFFFF, 1, 0xFFFFFFFE, 0)
    for (name, raw), start in zip(padded, starts):
        directory += _dir_entry(name, 2, 1, 0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF, start, len(raw))
    directory = directory.ljust(SECTOR, b'\0')[:SECTOR]
    head = bytearray(SECTOR)
    head[0:8] = bytes.fromhex('d0cf11e0a1b11ae1')
    struct.pack_into('<HHHHH', head, 24, 0x003E, 0x0003, 0xFFFE, 9, 6)
    struct.pack_into('<IIIII', head, 40, 0, 1, 1, 0, 4096)  # 目录扇区数 0、FAT 扇区 1 个、首个目录扇区 1、小流分界 4096
    struct.pack_into('<IIII', head, 60, 0xFFFFFFFE, 0, 0xFFFFFFFE, 0)  # 没有小 FAT、没有 DIFAT
    difat = [0] + [0xFFFFFFFF] * 108
    for i, v in enumerate(difat):
        struct.pack_into('<I', head, 76 + 4 * i, v)
    return bytes(head) + b''.join(struct.pack('<I', v) for v in fat) + directory + b''.join(raw for _name, raw in padded)


def _rec(kind, body):
    return struct.pack('<HH', kind, len(body)) + body


def _biff_str(s):
    """BIFF8 共享字符串表里的字符串（XLUnicodeString）：两字节长度、是否 UTF-16、内容。"""
    return struct.pack('<HB', len(s), 0x01) + s.encode('utf-16-le')


def minimal_xls_bytes():
    """最小的老版 Excel 工作簿（BIFF8）：一张表，A1:C3。
    第 1 行表头（文字），第 2 行文字、数字、带缓存结果的公式，第 3 行布尔值和错误值；外加一处合并单元格和一张隐藏表。
    不靠任何办公软件生成，用来验"拉下仓库就能读 .xls"。"""
    shared = ['门店', '营收', '日期', '城东店', '内联文字', '备注', '隐藏表的内容']
    def label(r, c, i, xf=0):
        return _rec(0x00FD, struct.pack('<HHHI', r, c, xf, i))
    def number(r, c, v):
        return _rec(0x0203, struct.pack('<HHHd', r, c, 0, v))
    def formula(r, c, v):
        # =B2*2：引用 B2（相对）、乘整数 2
        rgce = bytes([0x44]) + struct.pack('<HH', 1, 0xC001) + bytes([0x1E]) + struct.pack('<H', 2) + bytes([0x05])
        return _rec(0x0006, struct.pack('<HHHd', r, c, 0, v) + struct.pack('<HIH', 0, 0, len(rgce)) + rgce)
    def boolerr(r, c, value, is_err):
        return _rec(0x0205, struct.pack('<HHHBB', r, c, 0, value, 1 if is_err else 0))
    globals_head = (
        _rec(0x0809, struct.pack('<HHHH', 0x0600, 0x0005, 0x096C, 0x07C9))
        + _rec(0x0042, struct.pack('<H', 1200))  # CODEPAGE：UTF-16
        + _rec(0x0031, struct.pack('<BHHHBBBB', 5, 0, 200, 0, 0, 2, 0, 1) + b'Arial')  # FONT
        + _rec(0x00E0, struct.pack('<HHHHHBBBBBBHHH', 0, 0, 0, 0xFFF5, 0x20, 0, 0x20, 0, 0, 0x20, 0, 0, 0, 0))  # XF
    )
    sst_body = struct.pack('<II', len(shared), len(shared)) + b''.join(_biff_str(s) for s in shared)
    def boundsheet(pos, hidden, name):
        return _rec(0x0085, struct.pack('<IH', pos, 1 if hidden else 0) + struct.pack('<BB', len(name), 0x01) + name.encode('utf-16-le'))
    sheet1 = (
        _rec(0x0809, struct.pack('<HHHH', 0x0600, 0x0010, 0x096C, 0x07C9))
        + _rec(0x0200, struct.pack('<IIHH', 0, 3, 0, 3))  # DIMENSIONS
        + label(0, 0, 0) + label(0, 1, 1) + label(0, 2, 2)
        + label(1, 0, 3) + number(1, 1, 128.5) + formula(1, 2, 257.0)
        + boolerr(2, 0, 1, False) + boolerr(2, 1, 0x07, True) + label(2, 2, 5)
        + _rec(0x00E5, struct.pack('<H', 1) + struct.pack('<HHHH', 2, 2, 0, 1))  # MERGEDCELLS：A3:B3（行、列都含止）
        + _rec(0x000A, b'')
    )
    sheet2 = (
        _rec(0x0809, struct.pack('<HHHH', 0x0600, 0x0010, 0x096C, 0x07C9))
        + _rec(0x0200, struct.pack('<IIHH', 0, 1, 0, 1))
        + label(0, 0, 6)
        + _rec(0x000A, b'')
    )
    # 两张表在流里的位置要写进 BOUNDSHEET：记录本身的大小与位置无关，先用 0 量出长度再回填
    def globals_part(pos1, pos2):
        return globals_head + _rec(0x00FC, sst_body) + boundsheet(pos1, False, '销售') + boundsheet(pos2, True, '隐藏表') + _rec(0x000A, b'')
    pos1 = len(globals_part(0, 0))
    stream = globals_part(pos1, pos1 + len(sheet1)) + sheet1 + sheet2
    return minimal_cfb('Workbook', stream)


def _ppt_rec(rtype, body, ver=0, instance=0):
    """PowerPoint 记录：8 字节头（ver / instance、类型、长度）+ 正文。ver = 0xF 的是容器。"""
    return struct.pack('<HHI', (instance << 4) | ver, rtype, len(body)) + body


def minimal_doc_bytes(encrypted=False):
    """最小的老版 Word 工作稿（Word 97 结构）：一个片段、正文里有一张两行两列的表，另有脚注和页眉页脚。
    不靠办公软件生成，用来验"自带的标准库解析"。encrypted = True 时把"已加密"的标记置上。"""
    main = '老版 Word 简报\r第一段正文。\r甲\x07乙\x07\x07丙\x07丁\x07\x07结尾段落\r'
    footnotes, headers = '脚注一\r', '页眉文字\r页脚文字\r'
    text = (main + footnotes + headers).encode('utf-16-le')
    text_off = 0x800
    wd = bytearray(text_off + len(text) + 512)
    struct.pack_into('<HH', wd, 0, 0xA5EC, 193)  # 签名、nFib = 193（Word 97）
    struct.pack_into('<H', wd, 6, 0x0804)  # 语言
    struct.pack_into('<H', wd, 10, 0x0200 | 0x1000 | (0x0100 if encrypted else 0))  # 用 1Table、扩展字符、（加密）
    struct.pack_into('<H', wd, 12, 0x00BF)
    struct.pack_into('<HHH', wd, 0x20, 0x000E, 28, 0x0016)  # csw、（fibRgW 28 字节）、cslw
    struct.pack_into('<H', wd, 0x98, 0x005D)  # cbRgFcLcb
    struct.pack_into('<IIII', wd, 0x40, len(wd), 0, 0, len(main))  # cbMac、保留、保留、ccpText
    struct.pack_into('<IIIII', wd, 0x50, len(footnotes), len(headers), 0, 0, 0)  # ccpFtn、ccpHdd、ccpMcr、ccpAtn、ccpEdn
    wd[text_off:text_off + len(text)] = text
    # CLX：Pcdt（0x02）+ 长度 + PlcPcd（2 个 CP + 1 个 PCD：FC 指向文字，最高位 0 = 每字符 2 字节）
    plc = struct.pack('<II', 0, len(main) + len(footnotes) + len(headers)) + struct.pack('<HIH', 0, text_off, 0)
    clx = b'\x02' + struct.pack('<I', len(plc)) + plc
    table = bytearray(4096)
    table[:len(clx)] = clx
    struct.pack_into('<II', wd, 0x1A2, 0, len(clx))  # fcClx、lcbClx
    return minimal_cfb([('WordDocument', bytes(wd)), ('1Table', bytes(table))])


def minimal_ppt_bytes():
    """最小的老版 PowerPoint（97～2003 结构）：文档容器里两份清单（页、备注），持久目录指到两页和一份备注。
    不靠办公软件生成，用来验"自带的标准库解析"。"""
    def chars(s):
        return _ppt_rec(0x0FA0, s.encode('utf-16-le'))  # TextCharsAtom

    def ansi(s):
        return _ppt_rec(0x0FA8, s.encode('ascii'))  # TextBytesAtom

    def drawing(*atoms):
        return _ppt_rec(0x00F0, b''.join(atoms), ver=0xF)

    slide1 = _ppt_rec(0x03EE, drawing(chars('第一页标题'), chars('要点一\r要点二'), ansi('ASCII line')), ver=0xF)
    slide2 = _ppt_rec(0x03EE, drawing(chars('第二页标题'), chars('要点三')), ver=0xF)
    notes1 = _ppt_rec(0x03F0, _ppt_rec(0x000F, chars('1') + chars('这是备注'), ver=0xF), ver=0xF)

    def persist(pid):
        return _ppt_rec(0x03F3, struct.pack('<IIIIIII', pid, 0, 0, 0, 0, 0, 0))  # SlidePersistAtom：头 4 字节是 persistIdRef

    document = _ppt_rec(0x03E8, _ppt_rec(0x0FF0, persist(2) + persist(3), ver=0xF) + _ppt_rec(0x0FF0, persist(4), ver=0xF), ver=0xF)
    parts = [document, slide1, slide2, notes1]
    offsets, off = [], 0
    for part in parts:
        offsets.append(off)
        off += len(part)
    directory = b''.join(struct.pack('<III', i + 1, 1, o) for i, o in enumerate(offsets))  # persistId、个数、偏移
    stream = b''.join(parts) + _ppt_rec(0x1772, directory) + _ppt_rec(0x0FF5, struct.pack('<I', 0))
    return minimal_cfb([('PowerPoint Document', stream)])


def wide_xlsx_parts():
    """12 行 × 70 列的宽表（只内联字符串，不带样式）：用来试列数上限与起始行。"""
    rows = []
    for r in range(1, 13):
        cells = ''.join('<c r="%s%d" t="inlineStr"><is><t>%s</t></is></c>' % (_col_letter(c), r, ('c%d' % (c + 1)) if r == 1 else 'r%dc%d' % (r, c + 1))
                        for c in range(70))
        rows.append('<row r="%d">%s</row>' % (r, cells))
    return [
        ('[Content_Types].xml', XML_HEAD + (
            '<Types xmlns="%s"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
            '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>') % CT),
        ('_rels/.rels', XML_HEAD + '<Relationships xmlns="%s">%s</Relationships>' % (PKG_REL, rel('rId1', R + '/officeDocument', 'xl/workbook.xml'))),
        ('xl/workbook.xml', XML_HEAD + ('<workbook xmlns="%s" xmlns:r="%s"><workbookPr/><sheets><sheet name="宽表" sheetId="1" r:id="rId1"/></sheets></workbook>') % (S, R)),
        ('xl/_rels/workbook.xml.rels', XML_HEAD + '<Relationships xmlns="%s">%s</Relationships>' % (PKG_REL, rel('rId1', R + '/worksheet', 'worksheets/sheet1.xml'))),
        ('xl/worksheets/sheet1.xml', XML_HEAD + ('<worksheet xmlns="%s"><sheetData>%s</sheetData></worksheet>') % (S, ''.join(rows))),
    ]


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(2)
    out = sys.argv[1]
    os.makedirs(out, exist_ok=True)
    write_zip(os.path.join(out, 'report.docx'), docx_parts())
    write_zip(os.path.join(out, 'sales.xlsx'), xlsx_parts())
    write_zip(os.path.join(out, 'slides.pptx'), pptx_parts())
    write_zip(os.path.join(out, 'bundle.zip'), [
        ('README.txt', '包内说明：这是压缩包里的一段文字。'.encode('utf-8')),
        ('data/a.csv', 'a,b\n1,2\n'.encode('utf-8')),
    ])
    with open(os.path.join(out, 'gbk_notes.txt'), 'wb') as f:
        f.write('这是一段用 GBK 保存的中文说明。\n第二行：营收 128.5 万元。\n'.encode('gbk'))
    with open(os.path.join(out, 'gbk_sales.csv'), 'wb') as f:
        f.write('门店,营收\n城东店,128.5\n城西店,96.2\n'.encode('gbk'))
    with open(os.path.join(out, 'bom_sales.csv'), 'wb') as f:
        f.write('门店,营收\n城东店,128.5\n'.encode('utf-8-sig'))
    with open(os.path.join(out, 'utf16_notes.txt'), 'wb') as f:
        f.write('UTF-16 带BOM 的说明\n'.encode('utf-16'))
    with open(os.path.join(out, 'fake.docx'), 'wb') as f:
        f.write('这不是 Word 文件，只是一段改了扩展名的文字。\n'.encode('utf-8'))
    with open(os.path.join(out, 'mini.pdf'), 'wb') as f:
        f.write(MINI_PDF)
    with open(os.path.join(out, 'report.pdf'), 'wb') as f:
        f.write(text_pdf())
    # 老版 Office 的文件头（OLE 复合文档）加一段空数据：只够认出"这是老格式"，结构字段不合规（转换不了）
    with open(os.path.join(out, 'legacy.doc'), 'wb') as f:
        f.write(bytes.fromhex('d0cf11e0a1b11ae1') + bytes(64))
    # 文件头合规的 512 字节（签名、字节序、扇区大小、FAT 扇区数都对），后面没有内容：用来验"没装办公软件时怎么说"
    with open(os.path.join(out, 'legacy-valid.doc'), 'wb') as f:
        f.write(minimal_cfb_header())
    # 最小的老版 Excel 工作簿（真文件，不靠办公软件生成）：验"随仓库带的 xlrd 直接读 .xls"
    with open(os.path.join(out, 'legacy.xls'), 'wb') as f:
        f.write(minimal_xls_bytes())
    # 最小的老版 Word / PowerPoint 真文件（不靠办公软件）：验自带的简化解析；加密的那份只把标记置上
    with open(os.path.join(out, 'legacy-min.doc'), 'wb') as f:
        f.write(minimal_doc_bytes())
    with open(os.path.join(out, 'legacy-min-encrypted.doc'), 'wb') as f:
        f.write(minimal_doc_bytes(encrypted=True))
    with open(os.path.join(out, 'legacy-min.ppt'), 'wb') as f:
        f.write(minimal_ppt_bytes())
    write_zip(os.path.join(out, 'wide.xlsx'), wide_xlsx_parts())
    # 压缩包里套着 Word / Excel / PDF：读成员时要当场解析，不用先解压
    with zipfile.ZipFile(os.path.join(out, 'pack.zip'), 'w', zipfile.ZIP_DEFLATED) as pack:
        for name in ('sales.xlsx', 'report.pdf', 'report.docx'):
            with open(os.path.join(out, name), 'rb') as f:
                info = zipfile.ZipInfo('docs/' + name, date_time=FIXED_TIME)
                info.compress_type = zipfile.ZIP_DEFLATED
                pack.writestr(info, f.read())
        info = zipfile.ZipInfo('README.txt', date_time=FIXED_TIME)
        info.compress_type = zipfile.ZIP_DEFLATED
        pack.writestr(info, '说明文件'.encode('utf-8'))
    # 包里再套一个包：验"外层.zip/内层.zip/成员"这种写法
    import io as _io
    inner_buf = _io.BytesIO()
    with zipfile.ZipFile(inner_buf, 'w', zipfile.ZIP_DEFLATED) as inner:
        inner.writestr(zipfile.ZipInfo('a.txt', date_time=FIXED_TIME), '内层文本')
    with zipfile.ZipFile(os.path.join(out, 'nested.zip'), 'w', zipfile.ZIP_DEFLATED) as outer:
        outer.writestr(zipfile.ZipInfo('inner/inner.zip', date_time=FIXED_TIME), inner_buf.getvalue())
    with open(os.path.join(out, 'tiny.png'), 'wb') as f:
        f.write(tiny_png())
    with open(os.path.join(out, 'notes.md'), 'wb') as f:
        f.write('# 说明\n\n第一段。\n'.encode('utf-8'))
    serial = 46357.5
    print('写出目录：', out)
    print('Excel 日期样本 %s →' % serial, datetime(1899, 12, 30) + timedelta(days=serial))
    print('文件：', sorted(os.listdir(out)))


if __name__ == '__main__':
    main()
