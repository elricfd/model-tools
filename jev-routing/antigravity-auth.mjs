#!/usr/bin/env bun
// bun antigravity-auth.mjs -> Google OAuth for the Antigravity client, loopback on 51121
// same public client the agy binary and antigravity-oauth-proxy use, so one token serves all three
// prints the consent url and waits; the code comes back to /oauth-callback, no paste needed
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
const CLIENT_SECRET = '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';
const REDIRECT = 'http://localhost:51121/oauth-callback';
// aicode is the one the agy client asks for and the dvcrn proxy list omits; without it the quota
// endpoint answers 200 and generateContent answers 429 RESOURCE_EXHAUSTED, which reads like quota
const SCOPE = ['https://www.googleapis.com/auth/cloud-platform', 'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile', 'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs', 'https://www.googleapis.com/auth/aicode', 'openid'].join(' ');
const OUT = join(homedir(), '.config/antigravity-oauth-proxy/oauth_creds.json');

const b64u = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const verifier = b64u(randomBytes(48));
const state = b64u(randomBytes(16));
const auth = new URL('https://accounts.google.com/o/oauth2/auth');
auth.search = new URLSearchParams({
  client_id: CLIENT_ID, redirect_uri: REDIRECT, response_type: 'code', scope: SCOPE,
  code_challenge: b64u(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
  access_type: 'offline', prompt: 'consent', state,
}).toString();

const server = Bun.serve({
  port: 51121, hostname: '127.0.0.1',
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname !== '/oauth-callback') return new Response('waiting');
    if (u.searchParams.get('state') !== state) return new Response('state mismatch', { status: 400 });
    const code = u.searchParams.get('code');
    if (!code) return new Response('no code: ' + u.search, { status: 400 });
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
        redirect_uri: REDIRECT, grant_type: 'authorization_code', code_verifier: verifier }),
    });
    const tok = await res.json();
    if (!res.ok) return new Response('token exchange failed: ' + JSON.stringify(tok), { status: 400 });
    mkdirSync(join(homedir(), '.config/antigravity-oauth-proxy'), { recursive: true });
    writeFileSync(OUT, JSON.stringify({
      access_token: tok.access_token, refresh_token: tok.refresh_token,
      expiry_date: Date.now() + (tok.expires_in ?? 3600) * 1000, token_type: tok.token_type,
      scope: tok.scope, id_token: tok.id_token,
    }, null, 2) + '\n', { mode: 0o600 });
    console.log('saved ' + OUT);
    setTimeout(() => { server.stop(); process.exit(0); }, 300);
    return new Response('<h2>Antigravity token saved. Close this tab.</h2><p>local relay can start now.</p>',
      { headers: { 'content-type': 'text/html' } });
  },
});
console.log(auth.toString());
