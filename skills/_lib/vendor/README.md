# 随仓库带的第三方 Python 库

两个纯 Python 的小库（外加一个它们依赖的类型扩展文件），没有任何必须的编译依赖，合计约 1 MB。
放在这里是为了别人拉下仓库就能读 PDF 和老版 Excel（.xls），不用另外 pip install。
助手 `office_text.py` 启动时把这个目录放到模块搜索路径最前面。更新某个库时连同它的许可文件一起换，并改下表的版本号和日期。

| 目录 / 文件 | 库 | 版本 | 许可（同目录的文件） | 上游 | 带进来的日期 | 用在哪 |
|---|---|---|---|---|---|---|
| `pypdf/` | pypdf | 6.13.0 | BSD-3-Clause（`pypdf.LICENSE`） | https://github.com/py-pdf/pypdf | 2027-01-02 | 读 PDF 的文字层 |
| `typing_extensions.py` | typing_extensions | 4.15.0 | PSF-2.0（`typing_extensions.LICENSE`） | https://github.com/python/typing_extensions | 2027-01-02 | pypdf 在 Python 3.9 / 3.10 上要用的 |
| `xlrd/` | xlrd | 2.0.1 | BSD（`xlrd.LICENSE`） | https://github.com/python-excel/xlrd | 2027-01-02 | 读老版 Excel（.xls） |

源码原样带入，没有改动（只去掉了编译缓存）。许可全文在各库对应的 `.LICENSE` 文件里。
