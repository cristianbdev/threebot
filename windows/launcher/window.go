package main

import (
	"syscall"
	"unsafe"
)

// What go-webview2 leaves out of its window: a size that follows the display scale (Threebot.manifest
// makes Windows hand us real pixels) and a title bar that follows dark mode.

// The window's size at 100% scale.
const windowWidth, windowHeight = 1360, 900

var (
	dwmapi                    = syscall.NewLazyDLL("dwmapi.dll")
	advapi32                  = syscall.NewLazyDLL("advapi32.dll")
	kernel32                  = syscall.NewLazyDLL("kernel32.dll")
	procGetDpiForWindow       = user32.NewProc("GetDpiForWindow")
	procMonitorFromWindow     = user32.NewProc("MonitorFromWindow")
	procGetMonitorInfoW       = user32.NewProc("GetMonitorInfoW")
	procSetWindowPos          = user32.NewProc("SetWindowPos")
	procGetClassNameW         = user32.NewProc("GetClassNameW")
	procSetWindowLongPtrW     = user32.NewProc("SetWindowLongPtrW")
	procCallWindowProcW       = user32.NewProc("CallWindowProcW")
	procSetWindowsHookExW     = user32.NewProc("SetWindowsHookExW")
	procUnhookWindowsHookEx   = user32.NewProc("UnhookWindowsHookEx")
	procCallNextHookEx        = user32.NewProc("CallNextHookEx")
	procGetForegroundWindow   = user32.NewProc("GetForegroundWindow")
	procDwmSetWindowAttribute = dwmapi.NewProc("DwmSetWindowAttribute")
	procRegGetValueW          = advapi32.NewProc("RegGetValueW")
	procGetCurrentThreadID    = kernel32.NewProc("GetCurrentThreadId")
)

type rect struct{ left, top, right, bottom int32 }

type monitorInfo struct {
	size          uint32
	monitor, work rect
	flags         uint32
}

// sentMessage is Win32's CWPSTRUCT.
type sentMessage struct {
	lParam, wParam uintptr
	message        uint32
	hwnd           uintptr
}

// appWindow is the open window. Everything here runs on the window's own thread.
type appWindow struct {
	hwnd      uintptr
	icon      string
	proc      uintptr // go-webview2's window procedure
	dark      bool    // the title bar's colour now
	pageTheme bool    // the page has said which theme it shows, so Windows' setting no longer decides
}

// whenCreated calls prepare as the app's window is created, before it is shown: go-webview2 shows its
// window and only returns once the browser has started, and until then the window would have the
// wrong size and a white title bar. Call the result to stop listening.
func (a *appWindow) whenCreated() (stop func()) {
	const whCallWndProc, wmCreate = 4, 0x0001
	thread, _, _ := procGetCurrentThreadID.Call()
	hook, _, _ := procSetWindowsHookExW.Call(whCallWndProc, syscall.NewCallback(func(code, wParam, lParam uintptr) uintptr {
		if code == 0 {
			if m := *(**sentMessage)(unsafe.Pointer(&lParam)); m.message == wmCreate && isAppWindow(m.hwnd) {
				a.prepare(m.hwnd)
			}
		}
		r, _, _ := procCallNextHookEx.Call(0, code, wParam, lParam)
		return r
	}), 0, thread)
	return func() { procUnhookWindowsHookEx.Call(hook) }
}

// isAppWindow tells our window from the ones the browser puts inside it.
func isAppWindow(hwnd uintptr) bool {
	var class [64]uint16
	procGetClassNameW.Call(hwnd, uintptr(unsafe.Pointer(&class[0])), uintptr(len(class)))
	return syscall.UTF16ToString(class[:]) == webviewWindowClass
}

// prepare sizes the window for its monitor, colours its title bar and keeps both right from then on.
// Only the first call does anything.
func (a *appWindow) prepare(hwnd uintptr) {
	if a.hwnd != 0 {
		return
	}
	a.hwnd = hwnd
	const gwlpWndProc = ^uintptr(3) // -4
	a.proc, _, _ = procSetWindowLongPtrW.Call(hwnd, gwlpWndProc, syscall.NewCallback(a.handle))
	a.setDarkTitleBar(systemDarkMode())

	const monitorDefaultToNearest = 2
	monitor, _, _ := procMonitorFromWindow.Call(hwnd, monitorDefaultToNearest)
	info := monitorInfo{size: uint32(unsafe.Sizeof(monitorInfo{}))}
	if ok, _, _ := procGetMonitorInfoW.Call(monitor, uintptr(unsafe.Pointer(&info))); ok != 0 {
		a.move(initialRect(info.work, windowDPI(hwnd)))
	}
}

func (a *appWindow) handle(hwnd, msg, wParam, lParam uintptr) uintptr {
	const wmSettingChange, wmDpiChanged = 0x001A, 0x02E0
	switch msg {
	case wmDpiChanged:
		// Moved to a monitor with another scale, or the scale was changed: lParam points at the
		// rectangle Windows suggests, which keeps the window's apparent size.
		a.move(**(**rect)(unsafe.Pointer(&lParam)))
		setWindowIcon(hwnd, a.icon)
		return 0
	case wmSettingChange:
		if !a.pageTheme {
			a.setDarkTitleBar(systemDarkMode())
		}
	}
	r, _, _ := procCallWindowProcW.Call(a.proc, hwnd, msg, wParam, lParam)
	return r
}

func (a *appWindow) move(to rect) {
	const swpNoZOrder, swpNoActivate = 0x0004, 0x0010
	procSetWindowPos.Call(a.hwnd, 0, uintptr(to.left), uintptr(to.top), uintptr(to.right-to.left), uintptr(to.bottom-to.top), swpNoZOrder|swpNoActivate)
}

func (a *appWindow) setDarkTitleBar(dark bool) {
	if dark == a.dark {
		return
	}
	a.dark = dark
	const dwmwaUseImmersiveDarkMode, wmNCActivate = 20, 0x0086
	var value int32
	if dark {
		value = 1
	}
	procDwmSetWindowAttribute.Call(a.hwnd, dwmwaUseImmersiveDarkMode, uintptr(unsafe.Pointer(&value)), unsafe.Sizeof(value))
	// Windows 10 keeps the old colour until the title bar turns active or inactive: do both, ending
	// on the one it is.
	active := uintptr(0)
	if foreground, _, _ := procGetForegroundWindow.Call(); foreground == a.hwnd {
		active = 1
	}
	procSendMessageW.Call(a.hwnd, wmNCActivate, 1-active, 0)
	procSendMessageW.Call(a.hwnd, wmNCActivate, active, 0)
}

// pageThemeScript reports the theme the page shows, now and whenever it changes. The web app writes it
// to <html style="color-scheme"> (web/src/lib/themeEngine.ts), for its own setting and Windows' alike.
const pageThemeScript = `if (window === top) addEventListener("DOMContentLoaded", () => {
  const root = document.documentElement;
  let last = "";
  const report = () => {
    const scheme = root.style.colorScheme;
    if (scheme && scheme !== last) threebotPageTheme((last = scheme) === "dark");
  };
  new MutationObserver(report).observe(root, { attributeFilter: ["style"] });
  report();
})`

// systemDarkMode reports whether Windows' app mode is Dark (Settings > Personalization > Colors).
func systemDarkMode() bool {
	key, _ := syscall.UTF16PtrFromString(`Software\Microsoft\Windows\CurrentVersion\Themes\Personalize`)
	name, _ := syscall.UTF16PtrFromString("AppsUseLightTheme")
	const hkeyCurrentUser, rrfRtRegDword = 0x80000001, 0x10
	light, size := uint32(1), uint32(4)
	r, _, _ := procRegGetValueW.Call(hkeyCurrentUser, uintptr(unsafe.Pointer(key)), uintptr(unsafe.Pointer(name)), rrfRtRegDword, 0, uintptr(unsafe.Pointer(&light)), uintptr(unsafe.Pointer(&size)))
	return r == 0 && light == 0
}

// windowDPI is 96 at 100% scale, 144 at 150%.
func windowDPI(hwnd uintptr) int32 {
	if dpi, _, _ := procGetDpiForWindow.Call(hwnd); dpi != 0 {
		return int32(dpi)
	}
	return 96
}

// initialRect centres the window in the monitor's work area, at its scale but never larger than fits.
func initialRect(work rect, dpi int32) rect {
	width := min(windowWidth*dpi/96, work.right-work.left)
	height := min(windowHeight*dpi/96, work.bottom-work.top)
	left := work.left + (work.right-work.left-width)/2
	top := work.top + (work.bottom-work.top-height)/2
	return rect{left, top, left + width, top + height}
}
