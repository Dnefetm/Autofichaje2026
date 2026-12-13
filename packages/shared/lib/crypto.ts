import crypto from 'crypto';

const ALGORITHM = 'aes-256-cbc';
const DEV_FALLBACK_KEY = 'default-key-32-characters-long!!'; // Exactamente 32 bytes para desarrollo local
const IV_LENGTH = 16;

function getEncryptionKeyBuffer(): Buffer {
    const rawEnv = process.env.MARKETPLACE_TOKENS_ENCRYPTION_KEY;
    const rawKey = rawEnv && rawEnv.length > 0 ? rawEnv : undefined;

    if (!rawKey) {
        if (process.env.NODE_ENV === 'production') {
            throw new Error(
                '[crypto] MARKETPLACE_TOKENS_ENCRYPTION_KEY no configurada en producción (se requieren exactamente 32 bytes).'
            );
        }
        return Buffer.from(DEV_FALLBACK_KEY, 'utf8');
    }

    const keyBuf = Buffer.from(rawKey, 'utf8');
    if (keyBuf.length !== 32) {
        throw new Error(
            `[crypto] MARKETPLACE_TOKENS_ENCRYPTION_KEY inválida: longitud actual ${keyBuf.length} bytes (se requieren exactamente 32 bytes).`
        );
    }
    return keyBuf;
}

/**
 * Valida en tiempo de ejecución que la clave de cifrado tenga exactamente 32 bytes.
 */
export function validateEncryptionKey(): void {
    getEncryptionKeyBuffer();
}

/**
 * Encripta un texto usando AES-256-CBC
 */
export function encrypt(text: string): string {
    const key = getEncryptionKeyBuffer();
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
    let encrypted = cipher.update(text);
    encrypted = Buffer.concat([encrypted, cipher.final()]);
    return iv.toString('hex') + ':' + encrypted.toString('hex');
}

/**
 * Desencripta un texto usando AES-256-CBC
 */
export function decrypt(text: string): string {
    const key = getEncryptionKeyBuffer();
    const textParts = text.split(':');
    const iv = Buffer.from(textParts.shift()!, 'hex');
    const encryptedText = Buffer.from(textParts.join(':'), 'hex');
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    let decrypted = decipher.update(encryptedText);
    decrypted = Buffer.concat([decrypted, decipher.final()]);
    return decrypted.toString();
}
