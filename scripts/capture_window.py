"""用 GDI + PrintWindow 抓取窗口内容（屏幕被遮挡 / 远程桌面下 ImageGrab 只能拿到纯色时使用）。

PW_RENDERFULLCONTENT = 0x00000002 才能拿到 WebView2 的合成结果。

现在位于 scripts/ 下（仓库根目录），截图产物一律不入库（只需本机临时留存）。
"""

import ctypes
import struct
import sys
from ctypes import wintypes

from PIL import Image

user32 = ctypes.windll.user32
gdi32 = ctypes.windll.gdi32

# 必须在任何窗口 API 之前设置：否则 125% 缩放下 GetWindowRect 返回逻辑坐标，
# 而 PrintWindow 按物理像素绘制，导致截图只覆盖左上角一部分。
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:  # noqa: BLE001
    try:
        user32.SetProcessDPIAware()
    except Exception:  # noqa: BLE001
        pass

WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [
        ("biSize", wintypes.DWORD),
        ("biWidth", wintypes.LONG),
        ("biHeight", wintypes.LONG),
        ("biPlanes", wintypes.WORD),
        ("biBitCount", wintypes.WORD),
        ("biCompression", wintypes.DWORD),
        ("biSizeImage", wintypes.DWORD),
        ("biXPelsPerMeter", wintypes.LONG),
        ("biYPelsPerMeter", wintypes.LONG),
        ("biClrUsed", wintypes.DWORD),
        ("biClrImportant", wintypes.DWORD),
    ]


class BITMAPINFO(ctypes.Structure):
    _fields_ = [("bmiHeader", BITMAPINFOHEADER), ("bmiColors", wintypes.DWORD * 3)]


def find_main_window(title: str = "ZGit"):
    matches = []

    def callback(hwnd, _lparam):
        if not user32.IsWindowVisible(hwnd):
            return True
        length = user32.GetWindowTextLengthW(hwnd)
        if length == 0:
            return True
        buf = ctypes.create_unicode_buffer(length + 1)
        user32.GetWindowTextW(hwnd, buf, length + 1)
        if buf.value.strip() == title:
            rect = wintypes.RECT()
            user32.GetWindowRect(hwnd, ctypes.byref(rect))
            matches.append((hwnd, (rect.left, rect.top, rect.right, rect.bottom)))
        return True

    user32.EnumWindows(WNDENUMPROC(callback), 0)
    if not matches:
        raise SystemExit("找不到 ZGit 窗口")
    return matches[0]


def capture(hwnd: int, out_path: str) -> None:
    rect = wintypes.RECT()
    # 用窗口矩形（含标题栏），这样截图与用户看到的窗口一致
    user32.GetWindowRect(hwnd, ctypes.byref(rect))
    width = rect.right - rect.left
    height = rect.bottom - rect.top

    window_dc = user32.GetWindowDC(hwnd)
    mem_dc = gdi32.CreateCompatibleDC(window_dc)
    bitmap = gdi32.CreateCompatibleBitmap(window_dc, width, height)
    gdi32.SelectObject(mem_dc, bitmap)

    result = user32.PrintWindow(hwnd, mem_dc, 0x00000002)
    if result != 1:
        # 退回 0（某些系统上只支持旧语义）
        user32.PrintWindow(hwnd, mem_dc, 0x00000000)

    info = BITMAPINFO()
    info.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
    info.bmiHeader.biWidth = width
    info.bmiHeader.biHeight = -height  # 负值 = 自上而下
    info.bmiHeader.biPlanes = 1
    info.bmiHeader.biBitCount = 32
    info.bmiHeader.biCompression = 0  # BI_RGB

    buffer_size = width * height * 4
    buffer = ctypes.create_string_buffer(buffer_size)
    gdi32.GetDIBits(mem_dc, bitmap, 0, height, buffer, ctypes.byref(info), 0)

    gdi32.DeleteObject(bitmap)
    gdi32.DeleteDC(mem_dc)
    user32.ReleaseDC(hwnd, window_dc)

    image = Image.frombuffer("RGB", (width, height), buffer, "raw", "BGRX", 0, 1)
    image.save(out_path)
    print(f"saved {out_path} size={image.size}")


def click(hwnd: int, x: int, y: int) -> None:
    """真实鼠标点击（屏幕坐标注入）：WebView2 是子窗口，PostMessage 到主窗口收不到。"""
    import time

    rect = wintypes.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(rect))
    screen_x = rect.left + x
    screen_y = rect.top + y
    user32.SetForegroundWindow(hwnd)
    time.sleep(0.2)
    user32.SetCursorPos(screen_x, screen_y)
    time.sleep(0.1)
    user32.mouse_event(0x0002, 0, 0, 0, 0)  # LEFTDOWN
    time.sleep(0.06)
    user32.mouse_event(0x0004, 0, 0, 0, 0)  # LEFTUP
    time.sleep(0.6)


def main() -> None:
    hwnd, rect = find_main_window()
    print(f"hwnd={hwnd} rect={rect} size={(rect[2] - rect[0], rect[3] - rect[1])}")
    action = sys.argv[1] if len(sys.argv) > 1 else "shot"
    out = sys.argv[2] if len(sys.argv) > 2 else "shot.png"
    if action == "click":
        x, y = int(sys.argv[2]), int(sys.argv[3])
        click(hwnd, x, y)
        print(f"clicked client=({x},{y})")
        return
    capture(hwnd, out)


if __name__ == "__main__":
    main()
