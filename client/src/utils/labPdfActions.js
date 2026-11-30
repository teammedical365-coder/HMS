/**
 * Shared client-side helpers for Laboratory PDF blob error extraction, download, and printing.
 */

export async function extractBlobErrorMessage(err, fallback = 'PDF request failed') {
    try {
        const data = err?.response?.data;
        if (data instanceof Blob) {
            const text = await data.text();
            try {
                const parsed = JSON.parse(text);
                if (parsed?.message) return parsed.message;
            } catch (_) {
                if (text && text.length < 300) return text;
            }
        }
        return err?.response?.data?.message || err?.message || fallback;
    } catch (_) {
        return fallback;
    }
}

export function downloadPdfBlob(blob, filename = 'Diagnostic_Report.pdf') {
    const safeBlob = blob instanceof Blob ? blob : new Blob([blob], { type: 'application/pdf' });
    const url = URL.createObjectURL(safeBlob);
    const a = document.createElement('a');
    a.href = url;
    a.setAttribute('download', filename.endsWith('.pdf') ? filename : `${filename}.pdf`);
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Defer revoke slightly so Chromium finishes reading the blob stream for download
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function printPdfBlob(blob) {
    const safeBlob = blob instanceof Blob ? blob : new Blob([blob], { type: 'application/pdf' });
    const url = URL.createObjectURL(safeBlob);

    const win = window.open(url, '_blank');
    if (win) {
        win.addEventListener('load', () => {
            try { win.print(); } catch (_) {}
        });
        setTimeout(() => URL.revokeObjectURL(url), 60000);
        return;
    }

    // Fallback to hidden iframe when popup blocker blocks window.open
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    iframe.src = url;
    document.body.appendChild(iframe);

    const cleanup = () => {
        setTimeout(() => {
            if (document.body.contains(iframe)) document.body.removeChild(iframe);
            URL.revokeObjectURL(url);
        }, 1500);
    };

    iframe.onload = () => {
        try {
            iframe.contentWindow?.focus();
            if (iframe.contentWindow) {
                iframe.contentWindow.onafterprint = cleanup;
                iframe.contentWindow.print();
            } else {
                cleanup();
            }
        } catch (_) {
            cleanup();
        }
    };
}
