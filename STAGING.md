# Môi trường thử nghiệm CathomeStay

Blueprint nằm trên nhánh `staging` của backend. Chọn đúng nhánh này và file `render.yaml` trong Render. Cấp quyền đọc cả hai repo cho Render. Blueprint tạo một Web Service Free ở Singapore và một Static Site. Kiểm tra cả hai đều miễn phí trước khi tạo và không thêm custom domain. Bản cập nhật tự động chờ GitHub Actions của nhánh staging.

## Dữ liệu và quyền truy cập

- Tạo project Atlas riêng và cluster M0. Tạo tài khoản chỉ có quyền `readWrite` trên `bookingroom_staging`. Giới hạn truy cập theo dải IP outbound của dịch vụ Render. Nếu cần lấy IP sau khi tạo service, triển khai lại sau khi thêm IP.
- Nhập `STAGING_MONGODB_URI` trong Render. URI cần có dạng `mongodb+srv://USER:PASSWORD@HOST.mongodb.net/bookingroom_staging?retryWrites=true&w=majority`. Mã hóa các ký tự đặc biệt trong mật khẩu theo URL. Không sao chép tệp môi trường của VPS.
- Render tự tạo khóa JWT và mật khẩu cho `admin@example.invalid` và `guest@example.invalid`. Lấy mật khẩu từ `STAGING_ADMIN_PASSWORD` và `STAGING_GUEST_PASSWORD` trong phần Environment của API. Các mật khẩu tài khoản mẫu được đồng bộ lại khi khởi động.
- Staging công khai qua HTTPS. Chỉ dùng dữ liệu giả. Email thật bị tắt, do đó dùng tài khoản mẫu để đăng nhập. Muốn thử Google Login, cấu hình OAuth client thử nghiệm, thêm origin của web rồi đặt `STAGING_GOOGLE_CLIENT_ID` ở cả hai dịch vụ và build lại.
- Để thử upload, đặt `STAGING_CLOUDINARY_CLOUD_NAME`, `STAGING_CLOUDINARY_API_KEY` và `STAGING_CLOUDINARY_API_SECRET` riêng cho backend. Ảnh dùng thư mục `homestay-staging`. Không đưa secret lên frontend.

## Kiểm tra

1. Kiểm tra hostname thực tế khớp với `STAGING_WEB_ORIGIN` và `STAGING_API_URL`. Nếu Render thêm hậu tố, cập nhật hostname trong Blueprint, kiểm thử và cấu hình hai dịch vụ trước khi đăng nhập.
2. Kiểm tra `GET /api/ready` trả HTTP 200 cùng trường `environment` bằng `staging`. API trả 503 khi không ping được MongoDB. Dùng đường dẫn này cho giám sát từ bên ngoài. Kiểm tra log ở Render.
3. Đặt biến môi trường `STAGING_API_URL` như trong Blueprint và hai mật khẩu thử nghiệm để chạy `node scripts/smoke-staging.mjs`. Kiểm thử đặt và hủy một phòng mẫu, có để lại một booking đã hủy. Với API local, bỏ biến URL.
4. Mở trang web, tải lại đường dẫn /login, thử đăng nhập, lịch phòng, dashboard và xuất vé. Kiểm tra vé có cảnh báo thử nghiệm và không hiển thị QR thanh toán.

Không chuyển DNS, không merge staging vào main và không dừng VPS trong giai đoạn thử nghiệm.
