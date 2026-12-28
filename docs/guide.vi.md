# Hướng dẫn WorkSpaceAgent

[Trang giới thiệu](../README.vi.md) · [English](guide.md) · [Chạy từ mã nguồn](#chạy-từ-mã-nguồn) · [Dự án đầu tiên](#dự-án-đầu-tiên) · [Phím tắt](#phím-tắt) · [Xử lý sự cố](#xử-lý-sự-cố)

WorkSpaceAgent là ứng dụng máy tính giúp bạn làm việc với nhiều trợ lý lập trình trong cùng một cửa sổ. Bạn có thể giao một nhiệm vụ cho Codex trên nhánh Git riêng, mở Claude Code để rà soát và theo dõi những ô cần bạn trả lời trên tất cả dự án.

![Màn hình Code với năm ô terminal, cây dự án và thanh gửi lệnh chung](images/code-grid.png)

*Dự án minh họa sử dụng nội dung terminal giả lập. [Xem video giới thiệu 46 giây](https://github.com/Mieruko/WorkSpaceAgent-Releases/releases/download/v0.1.0/workspaceagent_3d_46s.mp4).*

## Chọn phiên bản

| Bạn muốn | Cách bắt đầu |
| --- | --- |
| Tải bộ cài Windows x64 | Tải [WorkSpaceAgent 0.1.5](https://github.com/Mieruko/WorkSpaceAgent-Releases/releases/tag/v0.1.5). Bộ cài và ứng dụng chưa ký số. Hãy đối chiếu SHA-256 trên trang phát hành trước khi cài. |
| Chạy từ mã nguồn trên Windows, macOS hoặc Linux | Làm theo hướng dẫn bên dưới. |
| Thử giao diện khi chưa có tài khoản AI | Mở một thư mục trong **Code** và chọn **Shell**. |

Ứng dụng sử dụng công cụ dòng lệnh (CLI) và tài khoản mà bạn đã cài trên máy. Nhà cung cấp từng CLI quản lý đăng nhập, hạn mức và chi phí.

## Chạy từ mã nguồn

Chuẩn bị **Node.js 22.12 trở lên** kèm npm, Git và môi trường có giao diện đồ họa. Để giao việc trong Git worktree riêng, dùng Git **2.38 trở lên**, một nhánh đã có ít nhất một commit và cấu hình tên cùng email cho Git.

```sh
git clone https://github.com/Mieruko/WorkSpaceAgent.git
cd WorkSpaceAgent
npm ci --include=optional
npm run dev
```

Cài thư viện ngay trên hệ điều hành và kiến trúc CPU mà bạn sẽ dùng. Một số gói trong nhóm `optional` cung cấp thành phần cần thiết cho terminal. Giữ cửa sổ chạy `npm run dev` mở trong khi dùng bản phát triển.

1. Bấm dấu **+** ở **Workspaces** rồi chọn thư mục dự án.
2. Trong **Code**, chọn một ô **Shell**, đặt số lượng các công cụ khác về 0 và bấm **Launch**. Chạy `node --version` trong ô vừa mở để kiểm tra.
3. Để dùng AI, cài CLI mong muốn rồi đăng nhập qua CLI đó. Bấm **Refresh CLIs** sau khi cài. Nếu vừa thay đổi `PATH`, hãy khởi động lại WorkSpaceAgent.
4. Chọn trợ lý và mở ô làm việc. Tự xử lý các yêu cầu đăng nhập, xác nhận tin cậy thư mục và cấp quyền.

Nếu đã mở bản cài đặt, bạn có thể chạy bản phát triển với hồ sơ riêng. Trong PowerShell, thay dòng cuối của phần cài đặt bằng hai dòng sau.

```powershell
$env:WSA_USER_DATA = (New-Item -ItemType Directory -Force -Path (Join-Path $env:TEMP 'wsa-dev')).FullName
npm run dev
```

Trên macOS hoặc Linux, dùng `WSA_USER_DATA="$(mktemp -d)" npm run dev`. Biến này tách dữ liệu ứng dụng. Hai phiên vẫn có thể dùng chung tệp dự án, thư mục cấu hình CLI và tài khoản bên ngoài.

## Dự án đầu tiên

[Dự án mẫu tính thời gian đọc](../examples/reading-time) dùng Node.js, có hai bài kiểm thử đang đạt và một tình huống để bạn thực hành. Hàm hiện tính một phút cho bài viết trống. Nhiệm vụ là sửa kết quả thành 0.

**Chuẩn bị.** Sao chép `examples/reading-time` sang một thư mục mới nằm ngoài kho WorkSpaceAgent. Mở terminal trong bản sao rồi chạy các lệnh sau.

```sh
git init -b main
git add reading-time.mjs reading-time.test.mjs
git commit -m "Start the reading-time example"
node --test
```

**Tạo nhiệm vụ.** Mở bản sao thành một workspace. Khởi chạy Claude Code, Codex hoặc Antigravity. Vào **Tasks**, nhập tiêu đề rồi mở **Add details**.

| Trường | Nội dung gợi ý |
| --- | --- |
| Title | Trả về 0 phút cho bài viết trống |
| Description | Sửa `readingMinutes` để xử lý chuỗi rỗng và chuỗi chỉ có khoảng trắng. Viết kiểm thử hồi quy. Giữ quy tắc làm tròn theo 200 từ mỗi phút. |
| Run in a separate Git worktree | Bật |
| Check commands | `node --test` |
| Acceptance checklist | Bài trống hoặc chỉ chứa khoảng trắng trả về 0. Bài 200 từ trả về 1. Bài 201 từ trả về 2. Nhập mỗi điều kiện trên một dòng. |

**Duyệt kết quả.** Thêm thẻ, chọn **Send to agent** và chọn ô đang rảnh. Khi tác vụ kết thúc, mở **Review changes & checks**. Xem thay đổi ở hai tệp, những bài kiểm thử mới và mã thoát của lệnh. Đánh dấu các tiêu chí đã xác minh. Dùng **Commit & merge** để ghép phiên bản vừa duyệt về nhánh xuất phát, sau đó chuyển thẻ sang **Done**.

Bạn cũng có thể tự sửa hai tệp và chạy `node --test` trong **Shell** để thử bài tập. Tính năng giao việc tự động cần một CLI lập trình được hỗ trợ.

## Các khu vực trong ứng dụng

| Khu vực | Công dụng |
| --- | --- |
| **Code** | Mở tối đa 16 ô cho mỗi dự án. Kéo tiêu đề để ghép hoặc đổi chỗ, thay kích thước và bấm **Tidy** để xếp lại. Lưu nhóm công cụ thường dùng. Dùng Broadcast để gửi lệnh đến một ô, các ô rảnh hoặc tất cả. |
| **Agent** | Lên lịch chạy tự động, xem lịch sử và mở thẻ Review gắn với từng lần chạy. |
| **Tasks** | Theo dõi **To do → In progress → Review → Done**. Khai báo việc phụ thuộc, lệnh kiểm tra và tiêu chí nghiệm thu. |
| **Swarm** | Giao mục tiêu cho Lead, phân việc cho thành viên và theo dõi trạng thái từng người nhận. |
| **Needs you** | Bấm chuông để đến đúng ô chờ trả lời, việc chưa rõ kết quả, kiểm tra lỗi, thẻ chờ duyệt, đội gián đoạn, lịch chạy hoặc tài khoản cần chú ý. |
| **Quota** | So sánh hạn mức, xem lý do loại tài khoản và kiểm tra phương án trước khi chọn **Run plan** hoặc **Auto-dispatch**. |
| **Memory** | Đọc, sửa, liên kết và tìm ghi chú chung của dự án. Xem mối liên hệ trên bản đồ. |
| **Browser** | Xem trang đang chạy trên máy qua nhiều tab, thử kích thước màn hình và mở công cụ phát triển. |

### Các công cụ được hỗ trợ

| Công cụ | Lệnh trên `PATH` | Mức tích hợp |
| --- | --- | --- |
| Claude Code | `claude` | Công cụ dự án |
| Codex | `codex` | Công cụ dự án |
| Antigravity | `agy` | Công cụ dự án |
| Cursor Agent | `cursor-agent`, sau đó `agent` | Terminal Code |
| Gemini CLI | `gemini` | Terminal Code |
| GitHub Copilot | `copilot` | Terminal Code |
| Aider | `aider` | Terminal Code |
| Shell | Shell của hệ thống | Lệnh tương tác |

**Công cụ dự án** hỗ trợ kết nối MCP, Swarm, giao việc trong worktree riêng và chạy theo lịch. Cách chọn mô hình, xem hạn mức và quản lý tài khoản tùy nhà cung cấp. **Terminal Code** hỗ trợ tương tác, Broadcast và nhận việc thủ công trong thư mục chung. Bạn thiết lập mô hình và đăng nhập trực tiếp trong CLI. Kiểm tra đường dẫn của lệnh `agent` nếu máy có nhiều chương trình cùng tên.

### Agent và Tasks

Vào **Agent → New routine** để chọn CLI và lịch chạy. Khi thử lần đầu, để **Allow file edits** ở trạng thái tắt. Bạn có thể yêu cầu trợ lý liệt kê những bài kiểm thử chịu ảnh hưởng của commit gần nhất và giải thích lý do. Bấm **Run now** để xem kết quả. Các lịch chạy dùng thư mục dự án và hoạt động khi ứng dụng mở. Nếu bỏ lỡ nhiều khung giờ, ứng dụng chạy bù một lượt. Những khung giờ đã tạm dừng được bỏ qua.

Mỗi lần chạy thành công gắn với một thẻ Review. Nếu workspace ban đầu đã đóng, chọn dự án khác và bấm **File in Review** hoặc chọn **Dismiss** để bỏ qua kết quả. Khi lưu gặp lỗi, ứng dụng sẽ thử lại và cho phép bấm **Retry now**.

- **Giao việc.** Sau khi gửi lệnh, ứng dụng còn chờ tín hiệu hoạt động của trợ lý. Khi thấy **Delivery unknown**, kiểm tra terminal và lịch sử phiên trước. Bạn có thể chuyển việc đã hoàn thành sang Review hoặc xác nhận trợ lý chưa nhận việc.
- **Worktree.** Bản làm việc riêng bắt đầu từ mã đã commit. Cài thêm thư viện và cấu hình cục bộ cần thiết. Các worktree vẫn dùng chung dữ liệu Git và quyền truy cập máy.
- **Kiểm tra.** Các lệnh chạy tuần tự, tối đa 10 phút mỗi lệnh. Lỗi kiểm tra hoặc chỉnh sửa sau khi kiểm tra sẽ chặn tích hợp. Chạy lại kiểm tra sau khi mở lại ứng dụng. Nhiệm vụ chưa có lệnh kiểm tra cần duyệt thủ công.
- **Ghép mã.** Giữ cây làm việc ban đầu sạch. Xem kỹ xung đột. Việc tiên quyết phải hoàn tất và phần mã ở worktree riêng phải được ghép. Khi xóa thẻ, nhánh và worktree vẫn còn. Dùng `git worktree list` để xem vị trí.
- **Bàn giao.** Trong Review, xem thay đổi rồi chọn **Preview report → Copy Markdown**. Đọc lại trước khi chia sẻ vì bộ lọc tự động có thể bỏ sót dữ liệu riêng.

### Swarm và khôi phục

Lead nhận mục tiêu và có thể tự xử lý. Khi chia việc, hãy nêu kết quả mong đợi, các tệp từng người được sửa và cách kiểm tra. Thành viên làm việc trong các ô Code mà bạn có thể mở xem. Dự án có thể yêu cầu duyệt độc lập và Lead cũng có thể yêu cầu người khác rà soát một nhiệm vụ cụ thể.

App theo dõi từng người nhận tin, phân biệt bản nháp đang nằm trong ô nhập, lệnh đã gửi và câu trả lời. Trước khi nghiệm thu, Lead cần đọc toàn văn và xử lý các câu hỏi, trở ngại và nhận xét có liên quan. Nếu terminal hiển thị một menu hoặc nội dung khó phân biệt với bản nháp, app có thể chờ bạn xử lý. Kiểm tra ô nhập trước khi gửi lại.

**Stop** lưu trạng thái dừng. Nếu app báo lưu thất bại, hãy thử lại. Khi mở lại ứng dụng, tab **Recovery** cho biết việc còn chờ và điều gì sẽ xảy ra nếu chọn **Resume**. Kiểm tra trạng thái từng người nhận trước khi gửi lại tin.

### Tài khoản và hạn mức

- Quản lý đăng nhập tại **Accounts**. Trong ô Claude Code hoặc Codex, bấm **Backups** để sắp thứ tự tài khoản dự phòng. **Auto-switch and continue** có thể sao chép lịch sử phiên sang tài khoản kế tiếp và gửi `continue` khi sẵn sàng. Chỉ bật nếu mọi tài khoản đã chọn đều được phép truy cập cùng dữ liệu dự án.
- **Quota** cho biết nguồn và thời điểm đo. Nếu nhà cung cấp tạm thời không phản hồi, bạn có thể vẫn thấy số liệu cũ. Dự báo chạm mức dự trữ là ước tính. Kiểm tra kế hoạch trước khi bật **Auto-dispatch**.
- Nếu ô dừng vì hết hạn mức, kiểm tra tài khoản, lần đo gần nhất và câu hỏi đang chờ trong terminal. Ứng dụng có thể đợi số liệu mới và ô nhập trống trước khi tiếp tục.

## Phím tắt

Trên macOS, dùng `Cmd` thay cho `Ctrl`.

| Tổ hợp | Chức năng |
| --- | --- |
| `Ctrl+Shift+N` | Mở thêm một ô cùng loại với ô đang chọn |
| `Ctrl+Shift+W` | Đóng ô đang chọn |
| `Ctrl+Shift+T` | Xếp lại các ô |
| `Ctrl+Shift+1` đến `9` | Chuyển đến ô theo số |
| `Ctrl+Shift+M` | Phóng to hoặc khôi phục ô |
| `Ctrl+Shift+K` | Mở hoặc đóng Tasks |

## Dữ liệu và quyền truy cập

Chỉ mở dự án bạn tin cậy. Lệnh terminal, lệnh kiểm tra và tác vụ theo lịch chạy trên máy của bạn. Hãy xem kỹ lệnh trước khi chạy. Nội dung yêu cầu, tệp và kết quả công cụ có thể được gửi đến nhà cung cấp mà bạn chọn.

| Vị trí | Dữ liệu |
| --- | --- |
| Thư mục dữ liệu người dùng của Electron | Trạng thái ứng dụng, đường dẫn dự án, hồ sơ tài khoản, lịch sử chạy và dữ liệu Swarm. Giữ riêng toàn bộ thư mục này. |
| `.wsa/memory/` trong dự án | Ghi chú Markdown dùng chung với các trợ lý. Kiểm tra quy tắc bỏ qua tệp của từng dự án trước khi commit. |
| `workspace-agent/worktrees/` bên trong thư mục Git chung | Các bản làm việc riêng với nhánh `wsa/task-<id>`. |
| Thư mục hồ sơ của CLI | Cấu hình nhà cung cấp, lịch sử phiên và thông tin đăng nhập. Giữ các tệp này ngoài commit và báo lỗi. |

Claude Code và Codex nhận cấu hình cầu nối MCP `workspace_agent` qua tham số khởi chạy. Với Antigravity, ứng dụng có thể đăng ký một mục MCP toàn cục. Dùng `agy mcp list` để xem. Cầu nối chuyển yêu cầu qua máy chủ cục bộ và xác định ô đã gửi.

### Quyền tài khoản và tệp tạm

- **Hồ sơ Codex.** Mỗi hồ sơ giữ cấu hình quyền riêng. Xem cảnh báo toàn quyền trong Accounts trước khi dùng hồ sơ cũ hoặc chuyển sang tài khoản dự phòng. Bản cũ có thể đã sao chép quyền từ hồ sơ mặc định. Hãy kiểm tra `config.toml` của từng hồ sơ vì bản nâng cấp giữ nguyên các thiết lập hiện có.
- **Khóa dịch vụ.** Ứng dụng lọc các biến môi trường thường chứa khóa trước khi mở trợ lý. Ô Shell thông thường vẫn giữ môi trường của bạn. Khi cần cho phép, liệt kê tên biến trong `WSA_ENV_ALLOW_CODEX` hoặc `WSA_ENV_ALLOW_CLAUDE`. Với ô dùng tài khoản phụ, thêm dấu gạch dưới và ID tài khoản viết hoa vào cuối tên biến cấu hình. Chỉ ghi tên biến, tuyệt đối không ghi giá trị khóa. Các tiến trình chạy dưới cùng người dùng hệ điều hành vẫn có thể đọc tệp của người dùng đó.
- **Tệp đã dán.** Bản tạm được lưu trong thư mục `pastes` của hồ sơ ứng dụng. Mặc định tệp hết hạn sau 24 giờ. Có thể đặt `WSA_PASTE_RETENTION_HOURS` từ 1 đến 168 giờ. Ứng dụng dọn tệp khi khởi động và mỗi giờ. Các bản trước có thể còn để lại tệp trong thư mục tạm của hệ thống.
- **Công cụ cục bộ.** Mỗi ô có mã xác thực MCP riêng, hết hiệu lực khi tiến trình kết thúc. Giữ kín thư mục `wsa-connections`.

## Đóng gói và kiểm thử

Chạy các lệnh sau tại thư mục gốc sau khi cài bằng `npm ci --include=optional`.

| Lệnh | Mục đích |
| --- | --- |
| `npm run dev` | Chạy Electron và tự tải lại khi sửa giao diện |
| `npm run typecheck` | Kiểm tra kiểu dữ liệu của main, preload và renderer |
| `npm test` | Kiểm thử main, shared và renderer |
| `npm run test:ui` | Biên dịch và kiểm thử Electron với hồ sơ tạm và CLI giả lập |
| `npm run build` | Biên dịch vào `out/` |
| `npm run preview` | Mở ứng dụng đã biên dịch |
| `npm run dist` | Tạo bộ cài trong `dist/` trên nền tảng hiện tại, không phát hành |

Đóng gói trên đúng nền tảng đích. [Quy trình GitHub Actions](../.github/workflows/platform-build.yml) quy định các nền tảng và bước chạy thử bản đóng gói.

| Nền tảng | Lệnh | Đầu ra |
| --- | --- | --- |
| Windows x64 | `npm run dist:win -- --x64` | NSIS `.exe` |
| macOS Apple Silicon hoặc Intel | `npm run dist:mac -- --arm64` hoặc `npm run dist:mac -- --x64` | `.dmg` |
| Linux x64 | `npm run dist:linux -- --x64` | `.AppImage` |

Trên Windows, kiểm tra bản đóng gói bằng `node scripts/platform-smoke.mjs dist/win-unpacked/WorkSpaceAgent.exe`. Khi phát hành Windows x64, cấu hình chứng thư ký mã tin cậy cho electron-builder và chạy `npm run release:win`. Lệnh này kiểm tra chữ ký ứng dụng lẫn bộ cài, tạo tệp SHA-256 và giữ kết quả trên máy. Dùng `npm run verify:win` để kiểm tra lại chữ ký. Phiên làm việc với nhà cung cấp thật có thể tiêu hao hạn mức. Bộ kiểm thử tiêu chuẩn sử dụng dữ liệu mô phỏng trên máy.

### Cấu trúc mã nguồn

| Đường dẫn | Vai trò |
| --- | --- |
| [src/main](../src/main) | Vòng đời Electron, tiến trình terminal, tìm CLI, lưu dữ liệu và các dịch vụ |
| [src/preload](../src/preload) | Cầu nối `window.api` giữa Electron và giao diện |
| [src/shared](../src/shared) | Kiểu dữ liệu và giao diện lập trình dùng chung |
| [src/renderer/src](../src/renderer/src) | React, Zustand, xterm.js, lưới terminal, bảng công việc và các màn hình |
| [scripts](../scripts) | Kiểm thử Electron, chạy thử bộ cài và mô phỏng Swarm |
| [build](../build) | Biểu tượng và kiểm tra thư viện theo từng nền tảng |

## Xử lý sự cố

| Hiện tượng | Cách kiểm tra |
| --- | --- |
| Thiếu CLI | Thử chạy lệnh trong terminal hệ thống, xác minh đường dẫn, làm mới hoặc khởi động lại app. |
| Mở bản phát triển nhưng thấy cửa sổ cũ | Đặt `WSA_USER_DATA` thành thư mục riêng khi khởi chạy. |
| Terminal lỗi trên máy mới | Chạy `npm ci --include=optional` trên đúng hệ điều hành và kiến trúc CPU. Tránh sao chép `node_modules` giữa các máy. |
| Không tạo được worktree hoặc không ghép được mã | Mở đúng gốc kho, xem `git status`, việc tiên quyết và kết quả kiểm tra gần nhất. |
| Nhiệm vụ có vẻ bị kẹt | Mở **Needs you**, kiểm tra ô gốc, hộp thoại cấp quyền, bản nháp, hạn mức và trạng thái giao việc. |

## Đóng góp và giấy phép

Xem [hướng dẫn đóng góp](../CONTRIBUTING.md) trước khi tạo pull request. Dùng [GitHub Issues](https://github.com/Mieruko/WorkSpaceAgent/issues) để báo lỗi hoặc đề xuất tính năng. Nếu báo cáo có nội dung nhạy cảm, làm theo [SECURITY.md](../SECURITY.md).

Xem [giấy phép của dự án](../LICENSE). Các thành phần bên thứ ba có giấy phép riêng. Dịch vụ bên ngoài áp dụng điều khoản của từng nhà cung cấp.
