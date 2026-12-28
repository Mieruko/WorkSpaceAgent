# WorkSpaceAgent

[![Source version](https://img.shields.io/github/package-json/v/Mieruko/WorkSpaceAgent?style=flat-square&label=source&color=087fba)](package.json)
[![Node.js 22](https://img.shields.io/badge/Node.js-22-398744?style=flat-square)](https://nodejs.org/en/download)
[![Native builds](https://img.shields.io/github/actions/workflow/status/Mieruko/WorkSpaceAgent/platform-build.yml?branch=main&style=flat-square&label=build)](https://github.com/Mieruko/WorkSpaceAgent/actions/workflows/platform-build.yml)
[![Noncommercial license](https://img.shields.io/badge/license-noncommercial-7655C6?style=flat-square)](LICENSE)

WorkSpaceAgent giúp bạn dùng Claude Code, Codex và các trợ lý lập trình khác trong cùng một cửa sổ. Bạn có thể chạy nhiều trợ lý song song, tách công việc bằng Git worktree và xem cả thay đổi lẫn kết quả kiểm thử trước khi ghép mã.

**[Đọc hướng dẫn sử dụng](docs/guide.vi.md)** · [English](README.md)

<a href="https://github.com/Mieruko/WorkSpaceAgent-Releases/releases/download/v0.1.0/workspaceagent_3d_46s.mp4">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="./docs/images/code-grid.png">
    <img src="./docs/images/intro.webp" alt="Video 46 giây giới thiệu lưới terminal, Swarm, duyệt thay đổi, Memory và Quota của WorkSpaceAgent. Bấm để tải bản có âm thanh." width="960">
  </picture>
</a>

[Tải video giới thiệu có âm thanh](https://github.com/Mieruko/WorkSpaceAgent-Releases/releases/download/v0.1.0/workspaceagent_3d_46s.mp4) · 46 giây · MP4 1080p

## Bắt đầu

**[Tải WorkSpaceAgent 0.1.5 cho Windows x64](https://github.com/Mieruko/WorkSpaceAgent-Releases/releases/download/v0.1.5/WorkSpaceAgent-0.1.5-win-x64.exe)** · [Điểm mới](https://github.com/Mieruko/WorkSpaceAgent-Releases/releases/tag/v0.1.5) · [SHA-256](https://github.com/Mieruko/WorkSpaceAgent-Releases/releases/download/v0.1.5/SHA256SUMS.txt)

Bộ cài và ứng dụng **chưa ký số**. Hãy đối chiếu SHA-256 với mã trên trang phát hành, lưu công việc và đóng WorkSpaceAgent trước khi cập nhật.

**Chạy từ mã nguồn trên Windows, macOS hoặc Linux** — Cài Git và Node.js 22.12 trở lên kèm npm, rồi mở terminal và chạy các lệnh sau.

```sh
git clone https://github.com/Mieruko/WorkSpaceAgent.git
cd WorkSpaceAgent
npm ci --include=optional
npm run dev
```

1. Bấm dấu **+** cạnh **Workspaces** và mở thư mục dự án.
2. Trong **Code**, chọn công cụ rồi bấm **Launch**. Bạn có thể chọn **Shell** để thử terminal khi chưa có tài khoản AI.
3. Vào **Tasks** để giao việc cho trợ lý đang rảnh. Bấm chuông **Needs you** để đến đúng câu hỏi hoặc kết quả đang chờ bạn duyệt.

Xem [hướng dẫn khởi chạy](docs/guide.vi.md#chạy-từ-mã-nguồn) để cài CLI, tạo hồ sơ phát triển riêng và xử lý lỗi cài đặt.

## Dự án đầu tiên

Hãy thử sửa một lỗi nhỏ trong [dự án tính thời gian đọc](examples/reading-time). Hàm đang tính một phút cho bài viết trống. [Hướng dẫn thực hành](docs/guide.vi.md#dự-án-đầu-tiên) chỉ cách giao lỗi này cho trợ lý, chạy `node --test`, xem từng thay đổi và ghép bản sửa vào nhánh ban đầu.

## Làm việc với trợ lý

- **Code** cho phép mở tối đa 16 ô terminal mỗi dự án. Bạn có thể lưu nhóm công cụ thường dùng hoặc gửi cùng một yêu cầu đến nhiều ô.
- **Agent** chạy công việc theo lịch và liên kết mỗi lần chạy thành công với một thẻ trong cột **Review**.
- **Swarm** cho phép Lead phân công, theo dõi phản hồi và kiểm tra kết quả trước khi nghiệm thu.

Claude Code, Codex và Antigravity hỗ trợ các công cụ dự án. Cursor Agent, Gemini CLI, GitHub Copilot và Aider có thể chạy trong lưới terminal. Xem [danh sách tích hợp](docs/guide.vi.md#các-công-cụ-được-hỗ-trợ) để biết từng lệnh và tính năng tương ứng.

## Phản hồi và đóng góp

Khi [báo lỗi](https://github.com/Mieruko/WorkSpaceAgent/issues/new), hãy ghi các bước tái hiện, hệ điều hành và phiên bản CLI. Nếu báo cáo chứa thông tin nhạy cảm, dùng [kênh báo lỗ hổng riêng tư](https://github.com/Mieruko/WorkSpaceAgent/security/advisories/new).

Để đóng góp, hãy xem [cấu trúc dự án](docs/guide.vi.md#cấu-trúc-mã-nguồn) và [cách chạy kiểm thử](CONTRIBUTING.md).

## Dữ liệu và quyền riêng tư

WorkSpaceAgent lưu trạng thái làm việc trên máy của bạn. Ghi chú dự án nằm trong `.wsa/memory/`. Lệnh và tác vụ theo lịch chạy với quyền cục bộ. CLI bạn chọn có thể gửi yêu cầu, mã và kết quả công cụ cho nhà cung cấp. Hãy đọc [hướng dẫn về dữ liệu và quyền truy cập](docs/guide.vi.md#dữ-liệu-và-quyền-truy-cập) trước khi chia sẻ dự án hoặc chuyển tài khoản.

## Giấy phép

Bản WorkSpaceAgent này được công bố theo [giấy phép PolyForm Noncommercial 1.0.0](LICENSE). Bạn có thể nghiên cứu, sửa đổi và chia sẻ mã cho dự án phi thương mại theo các điều khoản của giấy phép. Nếu muốn dùng để kinh doanh ngoài phạm vi được phép, bạn cần xin phép riêng từ chủ sở hữu bản quyền.

Các bản đã phát hành trước đây vẫn áp dụng điều khoản đi kèm khi phát hành. Các thành phần bên thứ ba có giấy phép riêng.
