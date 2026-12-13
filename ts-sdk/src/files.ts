/**
 * Files API - upload and manage private account files (30-day retention)
 */
import type { HTTPClient } from './http.js';
import { readFileSync } from 'fs';
import { basename } from 'path';

export interface File {
  id: string;
  userId: string;
  filename: string | null;
  contentType: string | null;
  fileSize: number | null;
  url: string | null; // Internal storage reference for workflows
  downloadUrl?: string | null;
  expiresAt?: string | null;
  state: string | null;
  error: string | null;
  createdAt: string | null;
}

function fileFromDict(data: any): File {
  return {
    id: data.id || '',
    userId: data.user_id || '',
    filename: data.filename === undefined ? '' : data.filename,
    contentType: data.content_type === undefined ? '' : data.content_type,
    fileSize: data.file_size === undefined ? 0 : data.file_size,
    url: data.url === undefined ? '' : data.url,
    downloadUrl: data.download_url ?? null,
    expiresAt: data.expires_at ?? null,
    state: data.state || null,
    error: data.error || null,
    createdAt: data.created_at || null,
  };
}

const EXTENSION_CONTENT_TYPES: ReadonlyArray<readonly [string, string]> = [
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.svg', 'image/svg+xml'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.txt', 'text/plain'],
  ['.md', 'text/markdown'],
  ['.json', 'application/json'],
  ['.csv', 'text/csv'],
  ['.html', 'text/html'],
  ['.xml', 'application/xml'],
  ['.pdf', 'application/pdf'],
  ['.zip', 'application/zip'],
  ['.gz', 'application/gzip'],
  ['.tar', 'application/x-tar'],
];

function guessContentType(filename: string): string {
  const lower = filename.toLowerCase();
  for (const [ext, contentType] of EXTENSION_CONTENT_TYPES) {
    if (lower.endsWith(ext)) return contentType;
  }
  return 'application/octet-stream';
}

export class Files {
  constructor(private http: HTTPClient) {}

  /**
   * Upload a local file to private account storage
   */
  async upload(filePath: string): Promise<File> {
    const content = readFileSync(filePath);
    const filename = basename(filePath);
    const contentType = guessContentType(filename);

    return this.uploadBytes(content, filename, contentType);
  }

  /**
   * Upload file bytes directly
   */
  async uploadBytes(content: Buffer, filename: string, contentType = 'application/octet-stream'): Promise<File> {
    const files = {
      file: { filename, content, contentType },
    };
    const data = await this.http.postMultipart('/api/files/multi', files);
    return fileFromDict(data);
  }

  /**
   * Upload a file from a URL (async backend processing)
   */
  async uploadUrl(url: string, path?: string): Promise<File> {
    const payload: any = { url };
    if (path) payload.path = path;

    const data = await this.http.post('/api/files/url', payload);
    return fileFromDict(data);
  }

  /**
   * Upload a file from base64-encoded data (async backend processing)
   */
  async uploadB64(
    data: string,
    filename: string,
    contentType?: string,
    path?: string
  ): Promise<File> {
    const payload: any = { data, filename };
    if (contentType) payload.content_type = contentType;
    if (path) payload.path = path;

    const result = await this.http.post('/api/files/b64', payload);
    return fileFromDict(result);
  }

  /**
   * Get file metadata and URL
   */
  async get(fileId: string): Promise<File> {
    const data = await this.http.get(`/api/files/${fileId}`);
    return fileFromDict(data);
  }

  /** Resolve a fresh signed download URL without forwarding product credentials to storage. */
  async downloadUrl(fileId: string): Promise<string> {
    return this.http.getRedirectLocation(`/api/files/${encodeURIComponent(fileId)}/download`);
  }

  /**
   * Delete an uploaded file
   */
  async delete(fileId: string): Promise<any> {
    return await this.http.delete(`/api/files/${fileId}`);
  }

  /**
   * Wait for an async upload to complete
   */
  async waitReady(
    fileId: string,
    timeout: number = 60000,
    pollInterval: number = 1000
  ): Promise<File> {
    const start = Date.now();

    while (Date.now() - start < timeout) {
      const file = await this.get(fileId);

      if (file.state === 'done') {
        return file;
      }

      if (file.state === 'failed') {
        throw new Error(`File upload failed: ${file.error}`);
      }

      await new Promise(resolve => setTimeout(resolve, pollInterval));
    }

    throw new Error(`File ${fileId} did not complete within ${timeout}ms`);
  }

  /**
   * Check if file is ready
   */
  isReady(file: File): boolean {
    return file.state === 'done';
  }

  /**
   * Check if file upload failed
   */
  isFailed(file: File): boolean {
    return file.state === 'failed';
  }

  /**
   * Check if file is processing
   */
  isProcessing(file: File): boolean {
    return file.state === 'processing';
  }
}
