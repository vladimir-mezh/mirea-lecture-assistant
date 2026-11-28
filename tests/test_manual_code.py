from __future__ import annotations

import contextlib
import imaplib
import sys
import threading

import pytest

from mirea_lecture_assistant import manual_code
from mirea_lecture_assistant.email_otp import EmailAccount


class IdleServer:
    """A mailbox that answers IDLE the way RFC 2177 servers do."""

    def __init__(self, pushes, *, accept=True):
        self.pushes = list(pushes)  # untagged lines the server sends while idling
        self.accept = accept
        self.sent: list[bytes] = []
        self.sock = object()
        self.replies: list[bytes] = []

    def _new_tag(self):
        return b"A001"

    def send(self, data):
        self.sent.append(data)
        if data.endswith(b"IDLE\r\n"):
            self.replies.append(b"+ idling\r\n" if self.accept else b"A001 BAD no idle\r\n")
        elif data == b"DONE\r\n":
            self.replies.append(b"A001 OK IDLE terminated\r\n")

    def readline(self):
        if self.replies:
            return self.replies.pop(0)
        return self.pushes.pop(0)


def test_a_new_letter_wakes_the_wait_at_once():
    server = IdleServer([b"* 12 EXISTS\r\n"])
    ready = iter([False, False, True])

    changed = manual_code.idle_wait(
        server, 300, threading.Event(), ready=lambda _sock, _timeout: next(ready)
    )

    assert changed
    assert server.sent == [b"A001 IDLE\r\n", b"DONE\r\n"]  # IDLE is always closed
    assert server.replies == []  # the tagged end of IDLE was read, nothing left over


def test_a_quiet_mailbox_costs_nothing_until_the_refresh(monkeypatch):
    server = IdleServer([])
    clock = iter([0, 0, 100, 200, 301])
    monkeypatch.setattr(manual_code.time, "monotonic", lambda: next(clock))

    changed = manual_code.idle_wait(
        server, 300, threading.Event(), ready=lambda _sock, _timeout: False
    )

    assert not changed
    assert server.sent[-1] == b"DONE\r\n"


def test_stopping_ends_the_wait():
    server = IdleServer([])
    stop = threading.Event()

    def ready(_sock, _timeout):
        stop.set()
        return False

    assert not manual_code.idle_wait(server, 300, stop, ready=ready)
    assert server.sent[-1] == b"DONE\r\n"


def test_a_browser_waiting_for_mail_can_interrupt_a_silent_idle():
    server = IdleServer([])
    browser_waiting = threading.Event()

    def ready(_sock, _timeout):
        browser_waiting.set()
        return False

    assert not manual_code.idle_wait(
        server, 300, threading.Event(), ready=ready, wake=browser_waiting.is_set
    )
    assert server.sent == [b"A001 IDLE\r\n", b"DONE\r\n"]
    assert server.replies == []


def test_a_server_without_idle_is_reported():
    with pytest.raises(imaplib.IMAP4.error):
        manual_code.idle_wait(IdleServer([], accept=False), 300, threading.Event())


@pytest.mark.parametrize(
    ("title", "window_class", "program", "expected"),
    [
        ("Вход в МИРЭА - Google Chrome", "Chrome_WidgetWin_1", "chrome.exe", True),
        ("Вход в МИРЭА — Яндекс Браузер", "Chrome_WidgetWin_1", "browser.exe", True),
        ("Вход в МИРЭА - Microsoft Edge", "Chrome_WidgetWin_1", "msedge.exe", True),
        ("Sign in to mirea — Mozilla Firefox", "MozillaWindowClass", "firefox.exe", True),
        ("Входящие — Почта Mail.ru - Google Chrome", "Chrome_WidgetWin_1", "chrome.exe", False),
        # Electron apps share Chrome's window class: a chat named МИРЭА is no sign-in page.
        ("#мирэа - Discord", "Chrome_WidgetWin_1", "Discord.exe", False),
        ("МИРЭА — Visual Studio Code", "Chrome_WidgetWin_1", "Code.exe", False),
        ("МИРЭА — Блокнот", "Notepad", "notepad.exe", False),
        ("Вход в МИРЭА - Google Chrome", "Chrome_WidgetWin_1", "", False),  # unknown program
    ],
)
def test_codes_are_typed_only_into_a_browser_showing_mirea(title, window_class, program, expected):
    assert manual_code.looks_like_mirea_page(title, window_class, program) is expected


def test_the_watcher_reports_each_new_code_once_and_sleeps_in_idle(monkeypatch):
    found = []
    calls = []

    class Reader:
        polls = iter([None, "111111", None, "222222", None])

        def latest_uid(self, _account):
            return 40

        def _poll(self, _mailbox, folders, _since, after_uid, checked, _foreign, foreign_ok, **kw):
            # Recorded, not asserted here: the watcher survives any error and
            # would retry forever instead of failing the test.
            calls.append((folders, after_uid >= 40, foreign_ok, kw))
            return next(self.polls, None)

    class Mailbox:
        capabilities = ("IMAP4REV1", "IDLE")

        def select(self, *_args, **_kwargs):
            return "OK", [b"1"]

    @contextlib.contextmanager
    def connect(_account):
        yield Mailbox()

    idles = []

    def idle(_mailbox, seconds, stop, *, wake):
        assert not wake()
        idles.append(seconds)
        if len(idles) == 3:
            watcher.stop()
        return True

    monkeypatch.setattr(manual_code, "_authenticated_mailbox", connect)
    monkeypatch.setattr(manual_code, "_junk_folders", lambda _mailbox: [])
    monkeypatch.setattr(manual_code, "idle_wait", idle)
    account = EmailAccount("me@yandex.ru", "app-password")
    watcher = manual_code.CodeWatcher(account, found.append, reader=Reader())

    watcher._run()

    assert found == ["111111", "222222"]
    assert idles == [manual_code.IDLE_REFRESH_SECONDS] * 3  # no polling loop in between
    # Only letters about signing in: never a deadline reminder of the СДО.
    assert all(
        call
        == (
            ["INBOX"],
            True,
            False,
            {
                "sign_in_only": True,
                "inbox_selected": False,
                "prefer_inbox_headers": False,
                "full_inbox_scan": False,
            },
        )
        for call in calls
    )


@pytest.mark.parametrize("domain", ["gmail.com", "yandex.ru"])
def test_watcher_checks_inbox_and_junk_when_idle_has_no_push(monkeypatch, domain):
    waiting = threading.Event()
    found, delays, searches = [], [], []
    mailbox = IdleServer([])
    mailbox.capabilities = ("IDLE",)
    mailbox.select = lambda *_args, **_kwargs: ("OK", [b"2"])

    class Reader:
        def latest_uid(self, _account):
            return 40

        def _poll(
            self,
            _mailbox,
            folders,
            *_args,
            inbox_selected=False,
            prefer_inbox_headers=False,
            full_inbox_scan=False,
            **_kwargs,
        ):
            searches.append((folders, inbox_selected, prefer_inbox_headers, full_inbox_scan))
            if waiting.is_set() and "Spam" in folders:
                return "123456"

    def idle(server, seconds, stop, *, wake):
        assert not wake()
        waiting.set()
        return False  # no EXISTS was received

    def delivered(code):
        found.append(code)
        watcher.stop()

    monkeypatch.setattr(
        manual_code, "_authenticated_mailbox", lambda _a: contextlib.nullcontext(mailbox)
    )
    monkeypatch.setattr(manual_code, "_junk_folders", lambda _m: ["Spam"])
    monkeypatch.setattr(manual_code, "idle_wait", idle)
    watcher = manual_code.CodeWatcher(
        EmailAccount(f"me@{domain}", "app-password"),
        delivered,
        reader=Reader(),
        fast_mail_check_needed=waiting.is_set,
    )
    monkeypatch.setattr(watcher._stop, "wait", delays.append)

    watcher._run()

    assert found == ["123456"]
    fast_passes = manual_code.ACTIVE_FULL_SCAN_EVERY - 1
    gmail = domain == "gmail.com"
    interval = manual_code.GMAIL_ACTIVE_POLL_SECONDS if gmail else manual_code.ACTIVE_POLL_SECONDS
    assert delays == [interval] * fast_passes
    assert searches == [
        (["INBOX", "Spam"], False, False, False),
        *[(["INBOX"], not gmail, gmail, False)] * fast_passes,
        (["INBOX", "Spam"], False, gmail, gmail),
    ]


@pytest.mark.skipif(sys.platform != "win32", reason="the Windows clipboard itself")
def test_a_code_reaches_the_windows_clipboard_but_not_its_history():
    import ctypes
    from ctypes import wintypes

    assert manual_code.copy_secret("482915")

    user32, kernel32 = ctypes.windll.user32, ctypes.windll.kernel32
    user32.GetClipboardData.restype = wintypes.HANDLE
    kernel32.GlobalLock.restype = ctypes.c_void_p
    kernel32.GlobalLock.argtypes = [wintypes.HGLOBAL]
    assert user32.OpenClipboard(None)
    try:
        for name in (
            "ExcludeClipboardContentFromMonitorProcessing",
            "CanIncludeInClipboardHistory",
            "CanUploadToCloudClipboard",
        ):
            assert user32.IsClipboardFormatAvailable(user32.RegisterClipboardFormatW(name))
        handle = user32.GetClipboardData(13)  # CF_UNICODETEXT
        pointer = kernel32.GlobalLock(handle)
        try:
            assert ctypes.wstring_at(pointer) == "482915"
        finally:
            kernel32.GlobalUnlock(handle)
        user32.EmptyClipboard()
    finally:
        user32.CloseClipboard()
