/**
 * HTML for the sign-in pages. Nothing here is scripted, and the pages refuse
 * to be framed, cached or to leak a referrer.
 */

const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function page(title: string, body: string, status: number): Response {
  return new Response(
    `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
</head>
<body style="font-family:system-ui;max-width:400px;margin:80px auto;padding:0 16px;text-align:center">
${body}
</body>
</html>`,
    { status, headers: PAGE_HEADERS }
  );
}

export function codeEntryPage(challengeToken: string, error?: string): Response {
  const errorHtml = error
    ? `<p style="color:#b00020" role="alert">${escapeHtml(error)}</p>`
    : "";
  return page(
    "Enter your sign-in code",
    `<h2>Enter your sign-in code</h2>
<p>A code has been emailed to the owner of this vault. It expires in 10 minutes.</p>
${errorHtml}
<form method="post" action="/oauth/verify">
  <input type="hidden" name="token" value="${escapeHtml(challengeToken)}">
  <input name="code" required autofocus autocomplete="one-time-code" autocapitalize="characters"
    spellcheck="false" maxlength="12" placeholder="XXXX-XXXX" aria-label="Sign-in code"
    style="font:inherit;font-size:1.5rem;letter-spacing:.1em;text-align:center;width:100%;padding:12px;box-sizing:border-box">
  <p><button type="submit" style="font:inherit;padding:10px 24px">Authorise access</button></p>
</form>`,
    error ? 400 : 200
  );
}

export function messagePage(title: string, message: string, status: number): Response {
  return page(title, `<h2>${escapeHtml(title)}</h2>\n<p>${escapeHtml(message)}</p>`, status);
}
