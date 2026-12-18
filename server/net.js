// Shared help for network failures.

const CERT_CODES = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/;

/** True when a request failed because the HTTPS certificate wasn't trusted. */
export function isCertificateError(err) {
  for (let e = err, depth = 0; e && depth < 5; e = e.cause, depth++) {
    if (CERT_CODES.test(String(e.code ?? ''))) return true;
  }
  return false;
}

export const CERTIFICATE_HINT =
  'Something on this computer is intercepting HTTPS (often antivirus web scanning or a company proxy) and its certificate is not trusted. Exclude node.exe from the antivirus encrypted-connection scanning, or see Troubleshooting in the README.';
