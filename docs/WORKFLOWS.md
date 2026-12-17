# Workflows

Tài liệu này mô tả các quy trình làm việc của crash-kit. Mỗi workflow tương ứng với một hoặc nhiều skill.
Tất cả artifact của một project nằm trong `.crash-kit/` của project đó.

```
.crash-kit/
  project-notes.md          # kiến thức tích lũy: lệnh build, cách điều hướng màn hình, thiết bị, quyết định về SDK
  issues/<issueId>/
    dossier.md              # bản tóm tắt gọn cho agent đọc
    meta.json issue.json stats.json
    events/<eventId>.json   # event đầy đủ
    events/<eventId>.txt    # toàn bộ thread, toàn bộ frame (để grep)
    analysis.md             # các giả thuyết, nguyên nhân, cách tái hiện
    repro/                  # flow.yaml, restore.sh, result.md, log, exit-info
    report.md               # báo cáo cuối
  triage/<date>.md
  anr-audit-<date>.md
```

## W0. Cài đặt lần đầu cho mỗi project: `/crash-kit:setup`

1. Chạy kiểm tra các công cụ cần dùng: Firebase plugin, android-skills, android-dev MCP, Maestro, adb, đăng nhập Firebase.
2. Hỏi user muốn cài những công cụ còn thiếu nào. Công cụ được cài ở local scope của project và ghi vào ledger.
3. Thêm `.crash-kit/` vào `.git/info/exclude` (nếu user đồng ý).
4. Restart Claude Code để load plugin và MCP mới.

Các skill khác đều tự chạy bước kiểm tra này trước khi làm việc. Nếu thiếu công cụ, skill sẽ chuyển sang setup.

## W1. Sửa một issue từ link: `/crash-kit:fix <link>`

```
link -> fetch (toàn bộ thread) -> map vào code (đúng git revision của bản build)
     -> chẩn đoán (crash playbook | ANR: Google trace guide + ANR playbook)
     -> quyết định (external/thiếu dữ liệu -> không sửa code; độ tin cậy thấp hoặc thay đổi hành vi -> hỏi user)
     -> tái hiện trên thiết bị (tối đa 3 cách)
     -> sửa tối thiểu trong working tree -> verify (build, test, chạy lại flow tái hiện, exit-info sạch)
     -> report.md + hỏi có ghi note lên Crashlytics không
```

Kit không commit, không push và không đóng issue. Issue chỉ nên đóng sau khi bản sửa đã release và có traffic thật.

## W2. Triage hàng loạt: `/crash-kit:triage [anr|crash|link|file]`

1. Lấy danh sách issue từ một trong các nguồn:
   - Top issue trên Crashlytics.
   - Link danh sách issue.
   - File hoặc ảnh danh sách ANR do user gửi. Với cluster từ Play Console, kit khớp sang issue Crashlytics.
2. Phân tích top K issue song song bằng agent `crash-analyst`. Dossier nằm trên đĩa nên context chính vẫn gọn.
3. Gom nhóm theo nguyên nhân gốc. Một lỗi thường xuất hiện dưới nhiều issue id.
4. Xếp hạng theo số user trên bản đang có traffic (`top --by-version`), xu hướng, chi phí sửa. Issue chỉ còn ở bản cũ vào mục "đã fix trong code / chỉ ở bản cũ".
5. User chọn nhóm cần sửa. Mỗi nhóm được xử lý theo W1, lần lượt từng nhóm.

## W3. Audit ANR tĩnh: `/crash-kit:anr-audit [focus] [--issue <id>]`

Dùng trong 2 trường hợp:
- Trước mỗi lần release.
- Khi ANR không có stack (`nativePollOnce`, "root cause unknown").

Kit quét các nguồn rủi ro sau:
- Entry point chạy nền: receiver, service, provider, job, FCM.
- Chi phí cold start, gồm thứ tự khởi tạo SDK.
- View và WindowManager bị thay đổi ngoài main thread (sync barrier leak).
- I/O, lock và binder chạy trên main thread.

Một rủi ro chỉ được tính khi đã chứng minh đúng thread và chứng minh lời gọi bị block.

## W4. Kiểm tra regression sau release: `/crash-kit:triage regressed --version "<x (y)>"`

Kit lọc theo `SIGNAL_REGRESSED` và `SIGNAL_FRESH` của version mới, rồi gom nhóm như W2. Nên chạy 1-3 ngày sau khi rollout.

## W5. Tái hiện riêng: `/crash-kit:repro <issueId | mô tả>`

Kit build và cài app, ghi `restore.sh` cho các thay đổi cài đặt trên thiết bị, rồi kích hoạt lỗi (process death, cold start nền, doze, quyền, tải CPU, flow Maestro). Sau đó kit thu bằng chứng và khôi phục thiết bị.
Có thể dùng `repro` để kiểm tra lại một bản sửa mà không cần chạy cả W1.

## W6. Fix hàng loạt từ báo cáo triage: nhắn "fix hết các lỗi trong báo cáo"

Không cần lệnh. Kit chạy `fix --from-triage`: một plan cho cả batch (duyệt trước khi sửa), mỗi cluster sửa và verify xong mới sang cluster sau, bảng tổng kết cuối cùng, ghi `project-notes.md` và `watch.md`.

## W7. Commit và PR: `/crash-kit:ship`

Soạn commit message và PR body từ báo cáo của kit. Chỉ commit/push/PR khi bạn yêu cầu. `kit.cjs ship-plan` so working tree với baseline mà `fix` đã ghi, để chỉ stage phần thay đổi của fix.

## W8. Sau release: `/crash-kit:verify`

So sánh issue đã sửa giữa bản mới và bản cũ, kiểm tra mục chưa kiểm chứng, đề xuất đóng issue, ghi note hoặc sửa lại.

## Vòng tối ưu bộ kit

Sau mỗi lần chạy thật:
1. Xem `report.md`, `analysis.md` và `project-notes.md`. Kiểm tra chỗ agent đoán sai, thiếu dữ liệu hoặc tốn token.
2. Sửa playbook trong `references/`, sửa skill, hoặc sửa phần dossier trong `scripts/crashlytics.cjs`.
3. Chạy `node --test tests/*.test.cjs`. Nếu có thay đổi `kit.cjs`, chạy thêm `tests/e2e-isolation.sh`.
4. Cập nhật kit đang cài: `claude plugin marketplace update tevo-crash-kit && claude plugin update crash-kit@tevo-crash-kit`, rồi restart.
