import { execFileSync } from 'child_process';
import { X509Certificate } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { certificateSha256 } from '../../src/node-gateway/NodeTls';

/** A throwaway self-signed certificate made by the `openssl` CLI; never a real secret. */
export interface TestCert {
  cert: string;
  key: string;
  certFile: string;
  keyFile: string;
  /** How the Hub pins it: SHA-256 of the DER, hex. */
  sha256: string;
}

/** True when the `openssl` CLI is on PATH; suites that need certificates skip otherwise. */
export function hasOpenssl(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

export function tempDir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `xenon-${label}-`));
}

/** An ECDSA P-256 self-signed certificate valid for a day; `san` for a server certificate. */
export function makeCert(dir: string, name: string, san?: string): TestCert {
  const keyFile = path.join(dir, `${name}.key.pem`);
  const certFile = path.join(dir, `${name}.cert.pem`);
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      // Named-curve encoding: LibreSSL otherwise writes explicit parameters, which rustls refuses.
      '-pkeyopt',
      'ec_param_enc:named_curve',
      '-nodes',
      '-keyout',
      keyFile,
      '-out',
      certFile,
      '-days',
      '1',
      '-subj',
      `/CN=${name}`,
      // An end-entity certificate: OpenSSL 3 marks `req -x509` output CA:TRUE, which rustls refuses
      // as a server certificate (CaUsedAsEndEntity).
      '-addext',
      'basicConstraints=critical,CA:FALSE',
      ...(san ? ['-addext', `subjectAltName=${san}`] : []),
    ],
    { stdio: 'pipe' },
  );
  const cert = fs.readFileSync(certFile, 'utf8');
  return {
    cert,
    key: fs.readFileSync(keyFile, 'utf8'),
    certFile,
    keyFile,
    sha256: certificateSha256(new X509Certificate(cert).raw),
  };
}
