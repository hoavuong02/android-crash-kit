# crash-kit

Plugin Claude Code dùng để chẩn đoán, tái hiện và sửa crash/ANR của app Android, bắt đầu từ một link Firebase Crashlytics.

Bạn dán link issue Crashlytics cho Claude. Kit sẽ:
1. Đọc toàn bộ dữ liệu event, gồm mọi thread của ANR.
2. Đối chiếu với code đúng git revision của bản build bị lỗi.
3. Tái hiện lỗi trên thiết bị thật hoặc emulator.
4. Sửa code trong working tree. Kit không bao giờ tự commit.
5. Verify bản sửa và viết báo cáo.

Mục lục:
1. [Yêu cầu](#1-yêu-cầu)
2. [Cài kit vào Claude Code](#2-cài-kit-vào-claude-code-làm-1-lần-trên-mỗi-máy)
3. [Thiết lập cho một project Android](#3-thiết-lập-cho-một-project-android-làm-1-lần-cho-mỗi-project)
4. [Hướng dẫn sử dụng từng bước](#4-hướng-dẫn-sử-dụng-từng-bước)
5. [Kết quả kit tạo ra](#5-kết-quả-kit-tạo-ra)
6. [Cập nhật, chỉnh sửa, tối ưu kit](#6-cập-nhật-chỉnh-sửa-và-tối-ưu-kit)
7. [Gỡ cài đặt](#7-gỡ-cài-đặt)
8. [Xử lý sự cố](#8-xử-lý-sự-cố)
9. [Kiến trúc](#9-kiến-trúc)

---

## 1. Yêu cầu

| Thành phần | Kiểm tra | Ghi chú |
| --- | --- | --- |
| Claude Code CLI | `claude --version` | Bản có lệnh `claude plugin` |
| Node.js 18+ | `node -v` | Chạy script của kit và firebase-tools (qua `npx`) |
| Android SDK + `adb` | `adb version` | Đặt `ANDROID_HOME`, hoặc có `sdk.dir` trong `local.properties` |
| Java 17+ | `java -version` | Cần cho Gradle build và Maestro |
| Git | `git --version` | Kit đọc code theo đúng revision của bản build |
| Tài khoản Firebase | có quyền xem Crashlytics của project | Đăng nhập ở bước 3.1 |
| Thiết bị Android (khuyến nghị) | `adb devices` | Bật USB debugging, chấp nhận RSA key. Emulator cũng được |

Không cần cài sẵn plugin Firebase, android-skills hay Maestro. Kit tự kiểm tra và hỏi trước khi cài (bước 3.2).

---

## 2. Cài kit vào Claude Code (làm 1 lần trên mỗi máy)

### 2.1 Từ GitHub (cách chính)

```bash
claude plugin marketplace add hoavuong02/android-crash-kit
claude plugin install crash-kit@tevo-crash-kit
```

Repo: https://github.com/hoavuong02/android-crash-kit

### 2.2 Từ thư mục local (chỉ khi phát triển kit)

```bash
claude plugin marketplace add "/đường/dẫn/tới/android-crash-kit"
claude plugin install crash-kit@tevo-crash-kit
```

Một máy chỉ nên có một nguồn cho marketplace `tevo-crash-kit`. Muốn đổi nguồn: `claude plugin marketplace remove tevo-crash-kit`, rồi add lại.

### 2.3 Kiểm tra

```bash
claude plugin list                                    # thấy: crash-kit@tevo-crash-kit, Status: enabled
claude plugin details crash-kit@tevo-crash-kit        # 8 skills, 1 agent
```

Kit được cài ở **user scope**, nên dùng được cho mọi project.
Khi chưa được gọi, kit chỉ tốn khoảng 600 token mỗi session (phần mô tả skill).

---

## 3. Thiết lập cho một project Android (làm 1 lần cho mỗi project)

### 3.1 Đăng nhập Firebase

Kiểm tra:

```bash
npx -y firebase-tools@latest login:list
```

Nếu chưa đăng nhập, hoặc tài khoản không có quyền vào project Firebase:

```bash
npx -y firebase-tools@latest login              # mở trình duyệt để đăng nhập
npx -y firebase-tools@latest login:add          # thêm tài khoản khác
npx -y firebase-tools@latest login:use <email>  # chọn tài khoản mặc định
```

Bên trong Claude Code, gõ `! npx -y firebase-tools@latest login` để chạy lệnh ngay trong session.

### 3.2 Chạy setup

```bash
cd "<thư mục project Android>"
claude
```

Trong Claude Code:

```
/crash-kit:setup
```

Kit sẽ làm lần lượt:

1. **Kiểm tra** từng công cụ và in bảng trạng thái. Ví dụ:

   ```
   missing  required firebase         (latest 1.1.0)
   missing  required android-skills   (latest 1.0.24)
   ok       required android-dev     mcp:user:android-dev [external]
   ok       optional maestro-cli     cli:/home/pc/.maestro/bin/maestro v2.10.0 [external]
   missing  optional maestro-mcp
   ```

   - `[external]`: công cụ đã có sẵn. Kit dùng lại và **không bao giờ gỡ**.
   - `[kit]`: công cụ do kit cài.
2. **Hỏi** bạn muốn cài những công cụ nào. Khuyến nghị chọn tất cả mục `required`, và thêm `maestro-mcp` nếu có thiết bị.
   Công cụ được cài bản stable mới nhất, ở **local scope của project này**: chỉ trên máy này, không commit vào repo.
3. **Hỏi** cách giữ thư mục `.crash-kit/` ngoài git. Khuyến nghị chọn thêm vào `.git/info/exclude`: thay đổi chỉ nằm trên máy, không sửa `.gitignore`.
4. Tạo `.crash-kit/project-notes.md`: file ghi package, Firebase app id (release và debug), thiết bị. Kit đọc file này mỗi lần chạy và ghi thêm vào sau mỗi task.
5. Nếu có in `RESTART_REQUIRED`, bạn cần **restart Claude Code**:

   ```
   /exit
   claude --continue
   ```

### 3.3 Kiểm tra lại sau restart

```
/crash-kit:setup
```

Lần này mọi mục `required` phải ở trạng thái `ok`.

Có thể kiểm tra ngoài Claude bằng lệnh:

```bash
node ~/.claude/plugins/cache/tevo-crash-kit/crash-kit/*/scripts/kit.cjs check
```

### 3.4 Chuẩn bị thiết bị để tái hiện lỗi (khuyến nghị)

- Bật **Developer options** và **USB debugging**, cắm cáp. `adb devices` phải hiện `device`, không phải `unauthorized`.
- Nên dùng máy test. Kit có thể làm những việc sau trên máy:
  - Cài đè app.
  - Tạm đổi cài đặt (dark mode, font scale, "Don't keep activities", doze, quyền app). Mọi thay đổi được ghi vào `restore.sh` và tự khôi phục khi xong.
  - Kit **không** factory reset, **không** xóa dữ liệu app khác, và **không** gỡ app nếu bạn chưa đồng ý.
- Nếu máy đang có bản cài từ Google Play (khác chữ ký), cài bản debug sẽ báo `INSTALL_FAILED_UPDATE_INCOMPATIBLE`. Kit sẽ hỏi trước khi gỡ, vì gỡ app sẽ mất dữ liệu app.

---

## 4. Hướng dẫn sử dụng từng bước

Bạn có thể ra lệnh bằng câu tự nhiên, ví dụ: "sửa crash này giúp tôi: <link>". Claude sẽ tự chọn skill phù hợp.
Gọi trực tiếp bằng slash command thì chắc chắn hơn.

### 4.1 Sửa một crash/ANR từ link: `/crash-kit:fix`

**Bước 1. Lấy link.**
- Vào Firebase Console > Crashlytics > chọn app > mở issue cần sửa > copy URL trên thanh địa chỉ.
- Muốn phân tích đúng một event cụ thể: mở event đó rồi mới copy URL. URL sẽ có `sessionEventKey=...`.
- Link dạng `.../crashlytics/app/android:<package>/issues/<id>` hoặc `.../crashlytics/app/<appId>/issues/<id>` đều được. Có thể dùng issue id 32 ký tự thay cho link.

**Bước 2. Gọi kit.**

```
/crash-kit:fix https://console.firebase.google.com/u/0/project/<project>/crashlytics/app/android:<package>/issues/<issueId>?time=last-seven-days
```

Các tùy chọn:
- `--no-repro`: bỏ qua bước tái hiện trên thiết bị.
- `--app <APP_ID>`: chỉ định Firebase app khi project có nhiều app.

**Bước 3. Kit tự chạy các bước sau.** Bạn có thể theo dõi trong chat.

| Bước | Kit làm gì | Bạn cần làm |
| --- | --- | --- |
| Preflight | Kiểm tra công cụ | Đồng ý cài nếu thiếu |
| Fetch | Tải issue, 5 event gần nhất (đủ mọi thread), phân bố version/OS/thiết bị, note cũ | Chọn app nếu kit hỏi |
| Map code | Đọc code đúng git revision của bản build bị lỗi | Không |
| Chẩn đoán | Lập tối đa 5 giả thuyết, tự phản biện, chọn nguyên nhân, phân loại lỗi | Cung cấp thêm dữ liệu nếu kit hỏi (vd subject ANR trên Play Console) |
| Quyết định | Không sửa code nếu lỗi do hệ thống/OEM hoặc thiếu dữ liệu. Hỏi trước nếu độ tin cậy thấp, hoặc bản sửa đổi hành vi, thứ tự khởi tạo SDK, hay cần nâng cấp thư viện | Duyệt kế hoạch |
| Tái hiện | Build, cài, kích hoạt lỗi (tối đa 3 cách, khoảng 20 phút), thu log/exit-info/trace, khôi phục máy | Cắm máy; xác nhận variant |
| Sửa | Sửa tối thiểu, thêm test hoặc flow Maestro khi phù hợp | Không |
| Verify | Build, chạy test, chạy lại kịch bản tái hiện 3 lần trở lên, kiểm tra không còn crash/ANR | Không |
| Báo cáo | Viết `report.md`, tóm tắt trong chat | Đọc báo cáo |
| Note Crashlytics | Hỏi có ghi note lên issue không | Trả lời có/không |

**Bước 4. Sau khi kit xong.**
1. Đọc `.crash-kit/issues/<issueId>/report.md`.
2. Xem thay đổi code: `git diff`.
3. Tự commit và tạo PR. Kit không commit, không push.
4. **Không đóng issue ngay.** Đợi bản sửa release và có traffic thật, xem issue trên version mới, rồi mới đóng (đóng trên console, hoặc nhờ Claude dùng tool `crashlytics_update_issue`).

### 4.2 Triage nhiều crash/ANR: `/crash-kit:triage`

Dùng khi có nhiều issue, hoặc có danh sách ANR tổng hợp.

**Cách gọi theo nguồn dữ liệu:**

```
/crash-kit:triage anr --days 30          # top ANR 30 ngày gần nhất trên Crashlytics
/crash-kit:triage crash --days 7         # top crash 7 ngày
/crash-kit:triage <link danh sách issue> # link Crashlytics không có /issues/<id>
/crash-kit:triage <đường dẫn file>       # CSV/TXT/ảnh danh sách ANR
```

Bạn cũng có thể dán danh sách hoặc ảnh chụp trực tiếp vào chat rồi gõ `/crash-kit:triage`.

**Với danh sách ANR từ Google Play Console** (Android vitals > Crashes and ANRs):
- Chụp hoặc copy danh sách cluster ANR.
- Nếu được, mở từng cluster lớn và copy dòng **subject**, ví dụ `Broadcast of Intent { act=... }`, `executing service ...`, `Input dispatching timed out`.
- Dòng subject là bằng chứng quan trọng nhất cho các ANR mà Crashlytics ghi "Root cause unknown" (`nativePollOnce`). Crashlytics thường không lưu stack cho loại ANR này.

**Kit sẽ:**
1. Chuẩn hóa danh sách, khớp cluster Play Console với issue Crashlytics.
2. Phân tích song song top 10 issue (đổi bằng `--top N`) bằng agent `crash-analyst`.
3. Gom thành **nhóm theo nguyên nhân gốc**. Ví dụ 3 issue `MyApp.initIap` là cùng một nhóm: SDK billing khởi tạo trên main thread.
4. Xếp hạng theo số user trên **bản đang có traffic** (bản cao nhất có ít nhất 5% user crash, không nhất thiết là bản mới nhất), xu hướng, chi phí sửa. Issue chỉ còn ở bản cũ được tách thành mục "đã fix trong code / chỉ ở bản cũ", kèm commit làm bằng chứng.
5. Ghi `.crash-kit/triage/<ngày>.md` và hỏi bạn chọn nhóm nào để sửa.
6. Sửa từng nhóm theo flow 4.1, lần lượt từng nhóm.

### 4.3 Kiểm tra regression sau release

Chạy 1–3 ngày sau khi rollout version mới:

```
/crash-kit:triage regressed --version "1.0.8 (36)"
```

Kit lọc các issue mới xuất hiện hoặc tái phát trên version đó (`SIGNAL_FRESH`, `SIGNAL_REGRESSED`), rồi gom nhóm như 4.2.
Tên version phải đúng định dạng `version (build)` như trên Crashlytics.

### 4.4 Audit rủi ro ANR trong code: `/crash-kit:anr-audit`

```
/crash-kit:anr-audit                       # toàn project
/crash-kit:anr-audit startup               # tập trung Application.onCreate, khởi tạo SDK
/crash-kit:anr-audit receivers             # broadcast receiver
/crash-kit:anr-audit --issue <issueId>     # xếp hạng rủi ro theo bằng chứng của một issue ANR
```

Dùng trong 2 trường hợp:
- Trước mỗi lần release.
- Khi ANR không có stack.

Kit chỉ báo một rủi ro khi đã chứng minh **đúng thread** (main) và **lời gọi thực sự block**. Kết quả ghi vào `.crash-kit/anr-audit-<ngày>.md`.
Skill này không sửa code. Bạn chọn mục cần sửa rồi chuyển sang `/crash-kit:fix`.

### 4.5 Chỉ tái hiện lỗi: `/crash-kit:repro`

```
/crash-kit:repro <issueId>
/crash-kit:repro "crash khi đổi ngôn ngữ rồi xoay màn hình" --variant adsTestDebug
```

Dùng để:
- Xác nhận lỗi trước khi sửa.
- Kiểm tra lại một bản sửa do người khác làm.

Kết quả nằm trong `repro/result.md`. Flow Maestro (`repro/flow.yaml`) có thể chuyển vào repo làm regression test (kit sẽ hỏi trước).

### 4.5a Gọi bằng ngôn ngữ thường, không cần lệnh

Các skill `fix`, `triage`, `repro`, `verify`, `ship` tự được gọi khi bạn nhắn tin. Ví dụ: "fix hết các lỗi trong báo cáo", "dán link Crashlytics", "bản 1.0.8 đã ra, kiểm tra lại các lỗi". Có 2 lớp bảo đảm:
- Mô tả skill có từ khóa tiếng Việt và tiếng Anh để Claude tự chọn skill.
- Hook `UserPromptSubmit` (`hooks/hooks.json`, `scripts/route-hint.cjs`) nhắc Claude dùng skill của kit khi câu nhắn nói về crash/ANR/Crashlytics. Hook im lặng với các câu không liên quan.

"Fix hết lỗi trong báo cáo" chạy `fix --from-triage`: kit đưa một plan cho cả batch, chờ bạn duyệt, rồi sửa từng cluster và verify trước khi sang cluster sau.

### 4.5b Kiểm chứng sau release: `/crash-kit:verify`

Đọc `.crash-kit/watch.md`, lấy số liệu Crashlytics của các issue đã sửa trên bản mới, so với các bản cũ, kiểm tra các mục "chưa kiểm chứng", rồi đề xuất đóng issue, ghi note, hoặc sửa lại. Chỉ đóng issue khi bản sửa đã có đủ người dùng.

### 4.5c Commit và PR: `/crash-kit:ship`

Viết commit message và nội dung PR từ báo cáo của kit (root cause, bảng kiểm chứng, mục chưa kiểm chứng, thay đổi hành vi, id issue). Chỉ commit hoặc tạo PR khi bạn yêu cầu.

Thay đổi chưa commit có từ trước khi fix không bị đưa vào commit. `fix` ghi lại working tree trước lần sửa đầu tiên (`.crash-kit/baseline/`). `ship` dùng `kit.cjs ship-plan` để chỉ stage phần của fix, kể cả khi một file có cả hai loại thay đổi.

### 4.6 Dùng script trực tiếp (không cần Claude)

```bash
K=$(ls -d ~/.claude/plugins/cache/tevo-crash-kit/crash-kit/* | tail -1)

node "$K/scripts/crashlytics.cjs" top --type ANR --days 30 --n 20            # top issue
node "$K/scripts/crashlytics.cjs" top --type FATAL --days 89 --by-version    # xếp theo bản đang có traffic
node "$K/scripts/crashlytics.cjs" fetch "<link hoặc issueId>"                # tạo dossier
node "$K/scripts/crashlytics.cjs" parse "<link>"                             # xem link trỏ tới app/issue/event nào
node "$K/scripts/kit.cjs" check                                              # trạng thái công cụ
node "$K/scripts/kit.cjs" ledger                                             # những gì kit đã cài
node "$K/scripts/kit.cjs" ship-plan                                          # tách thay đổi của fix khỏi thay đổi có từ trước
```

---

## 5. Kết quả kit tạo ra

Mọi file nằm trong `.crash-kit/` của project. Thư mục này không commit.

```
.crash-kit/
  project-notes.md            # kiến thức tích lũy: lệnh build, cách điều hướng màn hình, thiết bị, quyết định về SDK
  issues/<issueId>/
    dossier.md                # bản tóm tắt: phân bố, stack, thread đáng chú ý, breadcrumbs
    meta.json issue.json stats.json
    events/<eventId>.json     # event gốc
    events/<eventId>.txt      # toàn bộ thread và frame (để grep)
    analysis.md               # giả thuyết, nguyên nhân, cách tái hiện
    repro/                    # flow.yaml, restore.sh, result.md, log, exit-info
    report.md                 # báo cáo cuối
  triage/<date>.md
  anr-audit-<date>.md
```

Chi tiết các workflow xem [docs/WORKFLOWS.md](docs/WORKFLOWS.md).

---

## 6. Cập nhật, chỉnh sửa và tối ưu kit

### 6.1 Cập nhật bản cài sau khi sửa kit

Kit cài từ GitHub, nên mỗi lần sửa phải commit và push lên `main` trước:

```bash
git add -A && git commit -m "..." && git push
```

Rồi trên mỗi máy dùng kit:

```bash
claude plugin marketplace update tevo-crash-kit
claude plugin update crash-kit@tevo-crash-kit
```

Sau đó restart Claude Code. Nếu lệnh update báo không có thay đổi, tăng `version` trong `.claude-plugin/plugin.json` và `.claude-plugin/marketplace.json` rồi chạy lại.

### 6.2 Sửa ở đâu

| Muốn thay đổi | Sửa file |
| --- | --- |
| Quy trình của từng lệnh | `skills/<tên>/SKILL.md` |
| Kiến thức chẩn đoán ANR / crash | `references/anr-playbook.md`, `references/crash-playbook.md` |
| Cách tái hiện, lệnh adb | `references/repro-playbook.md` |
| Mẫu báo cáo | `references/report-templates.md` |
| Nội dung và độ dài dossier | `scripts/crashlytics.cjs` (`eventDetail`, `buildDossier`) |
| Danh sách công cụ phụ thuộc | `deps.json` (+ `scripts/kit.cjs` nếu thêm loại công cụ mới) |

### 6.3 Vòng tối ưu sau mỗi lần dùng thật

1. Đọc `report.md`, `analysis.md`, `project-notes.md`. Tìm chỗ agent đoán sai, thiếu dữ liệu, hoặc tốn token.
2. Sửa playbook, skill, hoặc script tương ứng.
3. Chạy test:

   ```bash
   node --test tests/*.test.cjs        # offline, vài giây
   tests/e2e-isolation.sh              # khi sửa kit.cjs: cài/gỡ thật trên 2 project tạm, khoảng 30 giây
   ```

4. Cập nhật bản cài (6.1).

---

## 7. Gỡ cài đặt

**Luôn gỡ bằng lệnh của kit.** Kit chỉ gỡ những gì nó đã cài; công cụ có sẵn từ trước giữ nguyên.

```
/crash-kit:uninstall                  # gỡ công cụ kit đã cài trong project hiện tại
/crash-kit:uninstall --all            # gỡ ở mọi project đã setup
/crash-kit:uninstall --all --self     # gỡ hết, kể cả chính kit
/crash-kit:uninstall --purge          # xóa luôn thư mục .crash-kit/ (dossier, report)
```

Sau khi gỡ, restart Claude Code.

Nếu bạn lỡ gỡ kit trực tiếp qua `/plugin` hoặc `claude plugin uninstall`, các công cụ kit đã cài sẽ còn lại. Ledger vẫn nằm ở `~/.claude/crash-kit/ledger.json`. Cài lại kit (mục 2) rồi chạy `/crash-kit:uninstall --all --self` để dọn.

---

## 8. Xử lý sự cố

| Hiện tượng | Nguyên nhân và cách xử lý |
| --- | --- |
| `Not logged in to Firebase` | Chạy `! npx -y firebase-tools@latest login` |
| `PERMISSION_DENIED` khi fetch | Tài khoản không có quyền vào project. Dùng `login:add`, rồi `login:use <email>` |
| `Cannot pick the Firebase app id` | Project có nhiều `google-services.json` (vd release và debug). Thêm `--app <APP_ID>`; kit liệt kê các app id tìm được |
| `An Internal error has occurred` | Lỗi tạm thời phía API Crashlytics. Script đã tự thử lại 2 lần. Đợi vài phút rồi chạy lại |
| `Internal API changed` | firebase-tools đổi cấu trúc nội bộ. Kit chuyển sang dùng tool MCP (bị cắt bớt thread). Báo lại để cập nhật `crashlytics.cjs` |
| Không thấy tool Crashlytics/adb sau setup | Chưa restart Claude Code sau khi cài |
| `RESTART_REQUIRED` | `/exit` rồi `claude --continue` |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | Máy đang có bản cài khác chữ ký. Gỡ bản đó (mất dữ liệu app) hoặc dùng máy khác |
| `adb devices` hiện `unauthorized` | Mở khóa máy, chấp nhận hộp thoại RSA |
| Gradle build lỗi | Kit không tự sửa file build. Kiểm tra credential, mạng, variant; ghi lệnh build đúng vào `project-notes.md` |
| `ledger ... is unreadable` | File ledger bị hỏng. Kit từ chối ghi đè để không mất dấu những gì đã cài. Sửa JSON trong `~/.claude/crash-kit/ledger.json` |
| Uninstall báo `FAILED` | Mục lỗi được giữ lại trong ledger. Sửa nguyên nhân rồi chạy `/crash-kit:uninstall` lần nữa |
| ANR "Root cause unknown" không có stack | Crashlytics không lưu thread cho event này. Cung cấp subject ANR từ Play Console, chạy `/crash-kit:anr-audit --issue <id>` |

---

## 9. Kiến trúc

### Thành phần

| Loại | Tên | Mô tả |
| --- | --- | --- |
| Skill | `setup`, `fix`, `triage`, `repro`, `anr-audit`, `verify`, `ship`, `uninstall` | Các lệnh `/crash-kit:*` ở mục 4 và 7 |
| Hook | `hooks/hooks.json` + `scripts/route-hint.cjs` | Nhắc Claude gọi skill của kit khi câu nhắn nói về crash/ANR |
| Agent | `crash-analyst` | Phân tích nhanh một issue, chỉ đọc. Triage dùng để chạy song song |
| Script | `scripts/crashlytics.cjs` | Đọc Crashlytics qua thư viện firebase-tools, lưu event đầy đủ, tạo dossier |
| Script | `scripts/kit.cjs` | Kiểm tra, cài, gỡ công cụ phụ thuộc, có ledger |
| Docs | `references/*.md` | Playbook ANR, crash, tái hiện; template report; ghi chú dữ liệu Crashlytics |

### Công cụ phụ thuộc (khai báo trong `deps.json`, không cài cùng kit)

| id | Công cụ | Bắt buộc | Dùng để |
| --- | --- | --- | --- |
| `firebase` | plugin `firebase@firebase` (Firebase MCP + skills) | có | Tool Crashlytics: note, đóng issue, report |
| `android-skills` | plugin `android-skills@android-skills` (Google) | có | `anr-audit-and-fix`, `android-profiler` (Perfetto), `r8-analyzer` |
| `android-dev` | MCP `android-dev-mcp-server` | có | adb: logcat, ANR trace, bugreport, tap/swipe, UI dump, quay màn hình |
| `maestro-cli` | Maestro CLI | không | Flow tái hiện lặp lại được |
| `maestro-mcp` | MCP `maestro mcp` | không | Agent điều khiển Maestro |

Quy tắc cài và gỡ:
- Kit chỉ cài sau khi bạn đồng ý, bản stable mới nhất, ở local scope của project.
- Mọi thứ kit cài được ghi vào `~/.claude/crash-kit/ledger.json`. Khi gỡ, kit chỉ xóa những mục có trong ledger.
- Công cụ đã có sẵn ở bất kỳ scope nào được dùng lại, đánh dấu `external`, và không bao giờ bị gỡ.
- Marketplace dùng chung giữa nhiều project được đếm số project đang dùng. Chỉ project cuối cùng gỡ mới xóa marketplace, để plugin của project khác không bị gỡ theo.
- Maestro CLI do kit cài: khi gỡ, kit chỉ xóa file do kit tạo và đúng các dòng PATH kit đã thêm vào shell rc.

### Vì sao có script đọc Crashlytics riêng

Firebase MCP (`crashlytics_list_events`, `crashlytics_batch_get_events`) cắt bớt event FATAL/ANR: chỉ giữ thread bị blame và tối đa 20 frame, và không có tùy chọn lấy đầy đủ.
Chẩn đoán ANR cần xem mọi thread, ví dụ thread đang giữ lock hoặc thread SDK đang bị block.
`scripts/crashlytics.cjs` dùng chính thư viện firebase-tools và phiên đăng nhập sẵn có để lấy event đầy đủ, lưu dữ liệu ra đĩa, rồi in một dossier gọn.
Firebase MCP vẫn được dùng cho thao tác ghi (note, đóng issue) và cho các câu hỏi tự do.

Rủi ro: script dựa vào API nội bộ của firebase-tools (`lib/crashlytics/*`). Nếu firebase-tools đổi cấu trúc, script báo `Internal API changed` và skill chuyển sang dùng tool MCP.

### Nguồn tham khảo

- [Diagnose and fix ANRs](https://developer.android.com/topic/performance/anrs/diagnose-and-fix-anrs) (Android Developers)
- [ANR at MessageQueue.nativePollOnce](https://stackoverflow.com/questions/71478162/anr-at-android-os-messagequeue-nativepollonce) (StackOverflow)
- [AI assistance for Crashlytics via MCP](https://firebase.google.com/docs/crashlytics/ai-assistance-mcp) (Firebase)
- [android/skills: anr-audit-and-fix](https://github.com/android/skills/tree/main/performance/anr-audit-and-fix) (Google)

## Giấy phép

MIT, dùng miễn phí. Xem [LICENSE](LICENSE).
