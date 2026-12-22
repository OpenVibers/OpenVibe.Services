// OpenVibe.Services — optional copy buttons (the value is always selectable without JavaScript).
//
// A button is <button type="button" class="copy" data-copy="#id" hidden>Label</button>: it shows only when the
// clipboard API is there and its target exists. openvibe-shared/boost swaps <main> in place between pages that load
// the same scripts (a link, Back, Forward), and this file does not run again for the new page: so the buttons are
// shown again on every `ov:boost:load`, and one click listener on the document serves every button, present or later.
// When the browser refuses the write, the value is selected instead and the button says so: copy it by hand.
(function () {
    'use strict';
    if (window.__ovCopy) { window.__ovCopy.show(document); return; }
    var SEL = 'button.copy[data-copy]';
    var hasClipboard = function () { return !!(navigator.clipboard && typeof navigator.clipboard.writeText === 'function'); };
    var targetOf = function (btn) { try { return document.querySelector(btn.getAttribute('data-copy')); } catch (e) { return null; } };

    function show(root) {
        if (!hasClipboard()) return;
        var list = root.querySelectorAll(SEL);
        for (var i = 0; i < list.length; i++) if (targetOf(list[i])) list[i].hidden = false;
    }

    // The button's own label comes back after a while, whatever it said before (Copy, Copy secret, …).
    function say(btn, text, ms) {
        if (btn._ovCopyLabel == null) btn._ovCopyLabel = btn.textContent;
        if (btn._ovCopyTimer) clearTimeout(btn._ovCopyTimer);
        btn.textContent = text;
        btn._ovCopyTimer = setTimeout(function () { btn.textContent = btn._ovCopyLabel; btn._ovCopyLabel = null; btn._ovCopyTimer = null; }, ms);
    }

    // The manual way: the whole value selected (an input's text, or the element's text), ready for the person to copy.
    function manual(btn, target) {
        try {
            if (typeof target.select === 'function') { target.focus(); target.select(); } else {
                var range = document.createRange();
                range.selectNodeContents(target);
                var sel = window.getSelection();
                sel.removeAllRanges();
                sel.addRange(range);
            }
        } catch (e) { /* the value is still on the page */ }
        say(btn, 'Selected: copy it', 4000);
    }

    document.addEventListener('click', function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest(SEL) : null;
        if (!btn) return;
        var target = targetOf(btn);
        if (!target) return;
        var text = typeof target.value === 'string' ? target.value : (target.textContent || '');
        var p;
        try { p = navigator.clipboard.writeText(text); } catch (e) { manual(btn, target); return; }
        Promise.resolve(p).then(function () { say(btn, 'Copied', 2000); }, function () { manual(btn, target); });
    });
    document.addEventListener('ov:boost:load', function () { show(document); });
    window.__ovCopy = { show: show };
    show(document);
})();
