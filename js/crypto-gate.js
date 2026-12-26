/**
 * AgentStar Proof-of-Reserves — Client-Side Zero-Knowledge Crypto Gate
 * PBKDF2-HMAC-SHA256 (210,000 iterations) + AES-256-GCM
 *
 * 비밀번호를 모르면 HTML/JS 소스만으로는 이더리움 주소와 메타정보를 확인할 수 없습니다.
 */
(function (globalScope) {
  const PBKDF2_ITERATIONS = 210000;
  const SALT_BYTES = 16;
  const IV_BYTES = 12;

  function bytesToBase64(bytes) {
    let binary = '';
    const arr = new Uint8Array(bytes);
    for (let i = 0; i < arr.length; i++) {
      binary += String.fromCharCode(arr[i]);
    }
    return btoa(binary);
  }

  function base64ToBytes(b64) {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  async function deriveAesKey(password, saltBytes, iterations = PBKDF2_ITERATIONS) {
    const subtle = globalScope.crypto && globalScope.crypto.subtle;
    if (!subtle) {
      throw new Error('이 브라우저는 Web Crypto API(HTTPS 또는 localhost)를 지원하지 않습니다.');
    }
    const enc = new TextEncoder();
    const keyMaterial = await subtle.importKey(
      'raw',
      enc.encode(password),
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );
    return subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations,
        hash: 'SHA-256',
      },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function encryptVaultPayload(payloadObj, password) {
    if (!password || password.length < 4) {
      throw new Error('비밀번호는 최소 4자 이상이어야 합니다.');
    }
    const salt = globalScope.crypto.getRandomValues(new Uint8Array(SALT_BYTES));
    const iv = globalScope.crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const key = await deriveAesKey(password, salt, PBKDF2_ITERATIONS);
    const plaintext = new TextEncoder().encode(JSON.stringify(payloadObj));
    const cipherBuf = await globalScope.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      plaintext
    );

    return {
      version: 1,
      kdf: 'PBKDF2-SHA256',
      iterations: PBKDF2_ITERATIONS,
      cipher: 'AES-256-GCM',
      salt: bytesToBase64(salt),
      iv: bytesToBase64(iv),
      ciphertext: bytesToBase64(new Uint8Array(cipherBuf)),
      updatedAt: new Date().toISOString(),
    };
  }

  async function decryptVaultPayload(encryptedVault, password) {
    if (!encryptedVault || !encryptedVault.ciphertext || !encryptedVault.salt || !encryptedVault.iv) {
      throw new Error('암호화된 볼트 설정이 올바르지 않습니다.');
    }
    const salt = base64ToBytes(encryptedVault.salt);
    const iv = base64ToBytes(encryptedVault.iv);
    const ciphertext = base64ToBytes(encryptedVault.ciphertext);
    const iterations = Number(encryptedVault.iterations) || PBKDF2_ITERATIONS;

    const key = await deriveAesKey(password, salt, iterations);

    let plainBuf;
    try {
      plainBuf = await globalScope.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv },
        key,
        ciphertext
      );
    } catch {
      throw new Error('비밀번호가 일치하지 않습니다.');
    }

    const decoded = new TextDecoder().decode(plainBuf);
    const parsed = JSON.parse(decoded);

    if (!parsed || !Array.isArray(parsed.wallets) || parsed.wallets.length === 0) {
      throw new Error('복호화된 볼트 데이터가 손상되었습니다.');
    }
    return parsed;
  }

  function buildVaultConfigSource(encryptedVault) {
    return `/**
 * AgentStar Proof-of-Reserves — Encrypted Vault Payload
 * Generated at: ${encryptedVault.updatedAt}
 *
 * 이 파일에는 AES-256-GCM으로 암호화된 볼트 데이터만 저장됩니다.
 * 실제 이더리움 주소와 소유자 정보는 올바른 비밀번호를 입력해야만
 * 브라우저 메모리 내에서 복호화됩니다.
 *
 * 설정 변경: node scripts/configure-vault.mjs 또는 tools/admin-setup.html
 */
window.AGENTSTAR_ENCRYPTED_VAULT = ${JSON.stringify(encryptedVault, null, 2)};
`;
  }

  globalScope.AgentStarCryptoGate = {
    PBKDF2_ITERATIONS,
    encryptVaultPayload,
    decryptVaultPayload,
    buildVaultConfigSource,
  };
})(typeof window !== 'undefined' ? window : globalThis);
