# MarkdownRE

MarkdownRE 是 RayStudioLabs 开发的免费开源 Markdown 阅读和编辑器。macOS 使用原生窗口；Windows 和 Linux 使用 Electron 桌面外壳，共享编辑器和预览功能。项目处于早期测试阶段，请保留重要文件的备份。

[下载测试版](https://github.com/RayStudioLabs/MarkdownRE/releases) · [MIT 许可证](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)

支持 Markdown 预览、Monaco 语法高亮编辑、四种窗口布局、主题、数学公式及 PDF 导出。点击工具栏的放大镜或按 Ctrl+F / ⌘F 可打开查找面板，支持区分大小写和正则表达式。编辑区可见时，可替换当前项或全部匹配项。分栏模式下，上下跳转会同步定位编辑器与预览。预览区可打开并调整宽度的目录抽屉，按标题层级浏览并跳转到文档相应位置。编辑工具栏提供常用 Markdown 格式快捷按钮，点击即可插入或切换格式，无需记住每种语法。安装包目前提供 macOS Apple Silicon 和 Windows/Linux x64 版本；Windows/Linux 包由对应系统的 GitHub Actions 环境构建并进行自动化测试，尚未在对应系统实机验证。

## 长文模式

达到 3,000 行或 196,608 个 UTF-16 单元时自动进入长文模式。打开文件、粘贴、普通输入和批量替换都可以触发。为避免一次插入过多内容，大段粘贴也可能提前进入长文模式。纯编辑时暂停预览。分栏和阅读时只渲染可见内容及相邻页面，目录和查找可以跳到未显示的位置。

- **打开与编辑**　原文件达到 1 MiB 时，应用在打开和刷新时分段解码，写入私有临时文件。较小的长文在进入编辑或分栏时转入临时存储。首次建立行号索引要分段扫描全文，之后按滚动位置读取。每 16,384 个换行位置存成一块，取消粘贴或替换时释放未提交的新块。编辑窗口通常最多装入 1,024 个显示行和 131,072 个 UTF-16 单元。光标滚出画面时会暂存光标所在的一个窗口。
- **保存与撤销**　新增文字追加到临时文件，编辑和撤销通过调整片段顺序完成。保存及另存按顺序分段写出完整正文，保留编码、字节序标记和换行格式。临时文件在写入前已移除文件名，重载或关闭文档后释放。重启时使用单独保存的会话副本。分页历史从进入长文模式时开始，最多保留 1,000 组操作，片段较多时会提前淘汰旧记录。撤销回短文后仍保留分页和重做能力。
- **选区与格式**　全选、复制、剪切、粘贴、删除和查找替换覆盖完整选区。超出编辑窗口的选区不执行局部缩进等命令。格式按钮只处理能确认块边界的局部选区，最多 128 行、8,192 个 UTF-16 单元。长文关闭按窗宽折行，特别长的单行会以 ↳ 标示续行，保存时不会插入额外换行。
- **预览**　分栏修改普通正文时优先只校验本页和相邻页。跨页或影响 Markdown 结构的修改会触发流式重建。超长代码块、超长单行和过深嵌套可能按纯文本显示。长表格可能重复表头，跨页列表、脚注、复杂 HTML 与引用的排版可能与整篇解析有差异。
- **粘贴**　大段粘贴每次最多写入 65,536 个 UTF-16 单元，确认写入后再取下一段。macOS 编辑区通过菜单或 ⌘V 粘贴单项大文本时，程序分段解码剪贴板里的 UTF-8 数据。系统剪贴板和浏览器粘贴事件仍可能提供一整份原始数据。粘贴期间可以点保存，程序会等所有片段就绪。中途写入失败时保留原文，排除故障后可以重新粘贴。
- **查找与替换**　长文查找分段扫描 Markdown 源文，包含标记、链接地址和代码。短文在纯预览模式下只搜索可见文字。所有正则匹配都在后台执行。长文只保留当前一页的 2,048 个匹配位置及稀疏索引，前后跳转可以跨页。超出单次读取范围的捕获组按位置引用。替换结果分段写入，整次操作可一步撤销。表达式过于复杂或超时时会提示缩小匹配范围，保留原文。
- **资源需求**　请为原文的 UTF-16 副本、后续追加内容和导出文件预留磁盘空间。临时存储不可用时，打开文件可能回退到内存读取。若编辑写入失败，程序会阻止保存，可在恢复空间后重试。复制或剪切大选区时仍需把选中内容交给系统剪贴板。

## 标签页和窗口

选择「文件 → 新建」或按 ⌘N（Windows / Linux 为 Ctrl+N），直接在当前文档窗口添加并选中空白标签。新标签加载时，原标签栏保持可见。没有文档窗口时才新建窗口。

Windows 和 Linux 上没有可恢复的标签时，启动页会显示「打开」和「新建」。通过「打开」选中的文件会在当前窗口的新标签页中显示。从文件管理器等外部入口打开的文档默认加入最近使用的文档窗口。再次打开同一文件会切换到已有标签。标签上的圆点表示有未保存的修改，鼠标移到圆点上可关闭该页。文件名过长时会显示省略号，悬停可查看完整名称。标签较多时可在标签栏滚动浏览。

- **拆出窗口**　把标签拖离标签栏，在空白处松开。
- **移动单页**　把标签拖到另一个窗口的可见区域后松开。
- **合并窗口**　把标签栏左侧的六点手柄拖到另一个窗口。所有标签将依次移入目标窗口，原窗口随即关闭。macOS 和 Windows 也支持拖动窗口标题栏到目标标签栏。
- **关闭当前标签**　点击标签上的 ×，或按 ⌘W（Windows / Linux 为 Ctrl+W）。关闭最后一个标签会关闭该窗口。

系统菜单「窗口」列出已打开的文档，点击文件名可切换到对应窗口和标签页，通过「窗口 → 关闭文档」可关闭指定文档。文件被其他程序修改后，点击工具栏的刷新按钮可从磁盘重新加载。有未保存的修改时，应用会先询问是否放弃。

同一行内用单双引号或中文引号包围的文字在预览中按原样显示，内部的 Markdown 符号不会被解析；引号外仍按正常语法渲染。

## 重启后继续工作

从 0.11.0 起，MarkdownRE 会在本机自动记录打开的文件和未命名草稿。退出应用或关闭最后一个文档窗口时，会等正在进行的分段粘贴、替换和写入完成。再次启动时，会恢复各窗口的位置和大小、标签顺序、选中的标签以及预览、编辑或分栏布局。每个窗口先加载选中的标签，其他标签在首次切换时加载。启动时指定已打开的文件会切到对应标签。

- **保留工作现场**　要保留所有窗口，在 macOS 上按 ⌘Q，在 Windows 或 Linux 上选择「文件 → 退出」。macOS 关闭最后一个文档窗口后，也可以从程序坞重新打开。用标签上的 ×、⌘W 或 Ctrl+W 关闭的标签不会恢复。多窗口时，先单独关闭的窗口也不会恢复。若要下次从空白状态开始，请逐个关闭全部标签。
- **保护原文件**　未修改的标签优先打开磁盘上的最新内容。未保存的修改和未命名草稿会从本地副本恢复，仍显示为未保存。原文件已变化时，保存前会询问是否覆盖。原件丢失或无法读取时，若有完整的副本，应用会打开副本并提示，可用「另存为」保存。
- **升级与备份**　首次从 0.10.1 或更早版本升级前，请先保存所有修改。旧版没有记录可供恢复。此后在同一用户目录下替换应用即可保留会话。异常中断只能恢复到最近一次成功写入的状态，撤销历史不会跨进程保存。
- **本地存储**　`workspace-v1.json` 保存路径和布局，`workspace-v1.documents/` 保存 UTF-8 明文副本，包括已打开文件的恢复副本。请为副本和更新时的临时文件预留足够的磁盘空间。备份时先退出应用，再一起复制这两项。若无法写入必要的草稿，应用会取消退出并提示。可恢复存储空间后重试，或另存文件再关闭标签。

| 平台 | 默认会话目录 |
| --- | --- |
| macOS 安装版 | `~/Library/Application Support/MarkdownRE/` |
| macOS 开发版 | `~/Library/Application Support/MarkdownRE Development/` |
| Windows | `%APPDATA%\markdownre\` |
| Linux | `~/.config/markdownre/`，设置了 `XDG_CONFIG_HOME` 时使用该目录下的 `markdownre/` |

## 界面语言

在系统菜单「显示 / View → 语言 / Language」中，可选择跟随系统或手动切换简体中文、繁体中文、英语、德语、法语、西班牙语、日语、韩语、葡萄牙语（巴西）和意大利语。选择会保存，并同步到打开的窗口。系统语言不受支持时默认使用英语；葡萄牙语地区统一使用巴西葡萄牙语。

应用菜单、工具栏、帮助和常见提示使用共享翻译。Monaco 编辑器自身的部分内置界面仍显示英语，原生系统对话框的系统按钮由操作系统控制。初版译文含机器翻译，欢迎母语使用者提交校对。

## 版本号

使用 `主版本.次版本.修订号`（语义化版本）。兼容的错误修复递增修订号，兼容的新功能递增次版本；不兼容的变更递增主版本。`0.x` 阶段尚未稳定，可能发生不兼容调整；此类调整递增次版本并在发行说明中标明。各平台保持相同版本号，关于窗口仅显示该版本号。

## 本地构建

需要 macOS、Xcode 命令行工具、Node.js 和 npm：

```sh
npm ci
npm test
./scripts/build-macos.sh
open build/MarkdwonRE.app
```

构建脚本产生当前机器架构的本地签名应用，不是公证或发行版。目标系统为 macOS 13 及以上，但尚未完成不同系统版本的实机验证。

`build/MarkdwonRE.app` 固定使用开发标识 `org.markdownre.app.development`，设置与安装版隔离。DMG 中的安装版使用 `org.markdownre.app`。两种构建的文件名都保持 `MarkdwonRE.app`；请通过 DMG 安装，避免用开发副本替换安装版。

### macOS 拖放安装镜像

```sh
./scripts/build-dmg.sh
```

脚本还需要 Python 3.10 或更新版本，并在 `build/dmg-tools/` 中安装固定版本的打包工具。生成的 `build/MarkdownRE-<版本>-<架构>.dmg` 使用与 SleepControl 相同的拖放安装界面；打开后将应用拖到 Applications 文件夹，再推出磁盘映像即可。镜像只支持构建机器的处理器架构。

替换安装后，先从**访达 → 应用程序**双击 `MarkdwonRE.app` 启动一次，再查看系统的应用列表。本地试用包在首次启动前可能仍处于 Launch Services 的 `launch-disabled` 状态；不要通过反复运行 `lsregister -f` 来修复图标，这可能重新触发该状态。

当前构建使用 ad-hoc 签名，未经 Apple 公证；如果 macOS 阻止打开，请先确认安装包来源，再到「系统设置 → 隐私与安全性」中允许打开。

验证开发包与安装镜像的标识、图标及签名：

```sh
./tests/macos-packaging.sh build/MarkdownRE-0.11.0-arm64.dmg
```

该检查只挂载镜像到临时目录，不安装或启动应用。

运行 `npm run build` 后，可用 `./tests/long-document.sh` 在 macOS 离屏 WKWebView 中验证十万行粘贴、撤销重做、立即保存、磁盘预览、刷新和回到编辑。测试会自行生成临时文件和粘贴事件，不读写系统剪贴板。用 `./tests/workspace.sh` 可在独立的 macOS 测试进程中验证重启恢复、应用路径变化、未保存的长文档、原件冲突、写入失败和关闭操作。

## 当前状态

通过“文件 → 另存为…”选择 PDF，或使用“文件 → 导出为 PDF…”，可将当前预览导出为浅色、A4 分页的 PDF。能在单页容纳的章节会尽量保持完整；上级标题、简介与第一个小节的开头会尽量放在一起。单页能容纳的表格会保持完整，较长表格按行分页并在续页重复表头。导出包含当前编辑内容，不会保存或更改原 Markdown 文档。远程图片需在导出时能够加载。

长文导出按 Markdown 结构分段，每批最多排版 32,768 个源文 UTF-16 单元和 432 个源文行。macOS 逐页输出，Electron 逐批打印并合并到临时文件，全部成功后才替换目标。批次交界可能提前换页。不同批次的内部锚点链接和 PDF 书签可能无法保留。单张大图和复杂公式仍可能增加内存占用。跨片段的链接定义按需回读。单个片段额外引入的定义超过 131,072 个 UTF-16 单元，或链接展开量、生成的 HTML 超过 4,194,304 个 UTF-16 单元时，导出会中止并保留原文件。

原型包含 Swift/AppKit 窗口与文件处理、WKWebView、Monaco 编辑器，以及基于 unified / remark / MathJax 的预览管线。预览管线有初步自动测试；应用的图形交互、文件类型关联、分隔与设置持久化、相对图片和编辑保存等功能仍需端到端测试。公式的 `\\(...\\)` 和 `\\[...\\]` 分隔符、Mermaid、完整的主题自定义等尚待实现或核实。

MarkdownRE 采用 MIT 许可证。应用包含的第三方组件许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 和 [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)。更新依赖后，可运行 `node scripts/generate-third-party-licenses.mjs` 更新许可汇总，并使用 `--check` 验证。

## Windows / Linux 版本

Windows 与 Linux 共用 `desktop/` 中的 Electron 外壳，继续复用 `web/` 的编辑器、预览、主题和工具栏。原 macOS Swift 外壳及 `scripts/build-macos.sh` 保留。

使用 Node.js 24 LTS，在源码目录执行：

```sh
npm ci
npm test
npm run start:desktop
```

桌面版支持多窗口、打开/新建/保存/另存为、退出前保存提示、外部文件修改检测、UTF-8/UTF-16（BOM）与换行符保留、相对路径图片、主题与分栏比例持久化。Windows/Linux 使用 Ctrl 快捷键。Markdown 预览不具有 Node.js 或任意文件访问权限；本地图片仅限当前文档目录及其子目录，符号链接也不能越界。

### 打包

```sh
# 在 Windows 上：NSIS 安装程序 + ZIP 便携包，x64
npm run dist:win
# 在 Linux 上：AppImage + tar.gz 便携包，x64
npm run dist:linux
# macOS 交叉打包便携版：Windows ZIP + Linux tar.gz，x64
npm run dist:portable
```

产物位于 `release/`。Windows ZIP 解压后运行 `MarkdownRE.exe`；Linux tar.gz 解压后运行 `./markdownre`。Linux 需要桌面图形环境和 Chromium 依赖（GTK、NSS、ALSA 等），tar.gz 不是完全静态程序。AppImage 在部分系统还需 FUSE 支持。默认构建没有代码签名。

Windows 安装程序文件名包含 `install`，会注册 Markdown 文件类型及 MR 文档图标。安装完成页默认勾选打开 Windows 默认应用设置；在系统设置中搜索 `.md` 并选择 MarkdownRE，即可完成默认应用设置。安装后也可以从「文件 → 设置为 .md 的默认应用」打开系统设置。ZIP 便携版不会注册文件关联。

Linux 桌面环境的文档图标按 MIME 类型和图标主题决定，并不一定跟随默认打开程序。需要 MR 文档图标时，可主动运行源码中的 `desktop/assets/install-linux-document-icons.sh install`；tar.gz 解压版中对应脚本位于 `resources/markdown-document-icons/`。该操作只修改当前用户的 `text/markdown` 图标，可能影响所有 Markdown 文件，即使以后更换默认应用。运行同一脚本的 `uninstall` 可移除这些图标；脚本会拒绝覆盖已有的不同用户图标。部分图标主题或文件管理器的缩略图预览可能优先显示其他图像，可能需要刷新文件管理器。

`.github/workflows/desktop.yml` 在 Windows 与 Ubuntu runner 上分别测试、打包并上传构建产物，不自动发布 Release。ARM64 可使用 electron-builder 的 `--arm64` 参数单独构建，目前交付以 x64 为主。

### 桌面集成验证

```sh
npm run test:desktop
# 无显示器的 Linux CI
xvfb-run -a npm run test:desktop
```

集成测试使用临时文档，覆盖打开、相对路径图片、编辑、保存、预览、取消关闭、十万行粘贴、磁盘快照、跨段查找和批量替换。也会用多次独立启动验证会话恢复、外部改动、未保存的长草稿和取消退出。测试会启动真实 Electron 窗口。隔离的 CI 或容器测试中可使用 `ELECTRON_TEST_CONTAINER=1`，正式启动不关闭沙箱。

运行 `npm run build` 后可单独执行压力测试。两个 PDF 测试都用 9 万行带编号的可见内容核对页序。Electron 压力测试需要 Poppler 的 `pdfinfo` 和 `pdftotext`。macOS 通过 PDFKit 验证，安装了 `pdftotext` 时会再核对一次。

```sh
# 按块生成输入，核对 1,000 万处命名捕获替换。32 MiB 只约束 Node 的 V8 老生代。
MARKDOWNRE_FIND_STRESS=1 node --max-old-space-size=32 --test tests/find-stream.test.js
MARKDOWNRE_PDF_STRESS=1 node tests/desktop-pdf-batches.cjs
# macOS 原生窗口
MARKDOWNRE_PDF_STRESS=1 ./tests/window-lifecycle.sh
```

实现参考：[Electron 安全文档](https://www.electronjs.org/docs/latest/tutorial/security)、[自定义协议](https://www.electronjs.org/docs/latest/api/protocol)、[electron-builder 多平台构建](https://www.electron.build/multi-platform-build)。
