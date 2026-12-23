/**
 * Renders API - managed AI rendering workflows
 */
import type { HTTPClient } from './http.js';
import { APIError } from './errors.js';

const renderSubmissionOptions = { singleTransmission: true } as const;

export interface Render {
  renderId: string;
  state: string;
  template: string | null;
  renderType: string | null;
  tags: string[] | null;
  resultUrl: string | null;
  resultFileId?: string | null;
  error: string | null;
  createdAt: number | null;
  startedAt: number | null;
  completedAt: number | null;
}

export interface RenderStatus {
  renderId: string;
  state: string;
  progress: number | null;
  resultFileId?: string | null;
  resultUrl?: string | null;
  error?: string | null;
}

export type RenderCatalog = Record<string, {
  templates: Record<string, {
    inputs: Record<string, { type: string; label?: string; default?: unknown; writable: boolean; required?: boolean; media?: boolean }>;
    outputs: Array<{ name: string; type: string }>;
  }>;
}>;

function renderFromDict(data: any): Render {
  return {
    renderId: data.id || data.render_id || '',
    state: data.state || '',
    template: data.template || data.meta?.template || null,
    renderType: data.type || data.render_type || null,
    tags: Array.isArray(data.tags) ? data.tags : null,
    resultUrl: data.result_url || null,
    resultFileId: data.result_file_id ?? null,
    error: data.error || null,
    createdAt: data.created_at || null,
    startedAt: data.started_at || null,
    completedAt: data.completed_at || null,
  };
}

function renderStatusFromDict(data: any): RenderStatus {
  return {
    renderId: data.id || data.render_id || '',
    state: data.state || '',
    progress: data.progress ?? null,
    resultFileId: data.result_file_id ?? null,
    resultUrl: data.result_url ?? null,
    error: data.error ?? null,
  };
}

export class Renders {
  static readonly DEFAULT_WAIT_TIMEOUT = 3600_000;
  static readonly DEFAULT_QUEUE_GRACE = 1800_000;
  static readonly DEFAULT_ACTIVE_GRACE = 300_000;

  constructor(private http: HTTPClient, private authHttp: HTTPClient = http) {}

  /** The deployment's single render-owned catalog, without a client registry. */
  async catalog(): Promise<RenderCatalog> {
    return this.http.get('/agents/flow/catalog');
  }

  async submit(family: string, template: string, inputs: Record<string, unknown> = {}): Promise<Render> {
    const params = { family, template, inputs };
    if (await this.hasIncludedRender()) {
      return this.submitOnce('/agents/flow/catalog', params);
    }
    return this.create(params);
  }

  private async hasIncludedRender(): Promise<boolean> {
    const access = await this.authHttp.get('/agents/flow/access', undefined, { redirect: 'error' });
    if (!access || typeof access.render !== 'boolean') {
      throw new Error('Invalid render entitlement response');
    }
    return access.render;
  }

  private async submitOnce(path: string, payload: Record<string, unknown>): Promise<Render> {
    const invalid = 'Invalid render receipt; submission outcome unknown';
    let data: unknown;
    try {
      data = await this.http.post(path, payload, renderSubmissionOptions);
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error(invalid);
      throw error;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(invalid);
    const receipt = data as Record<string, unknown>;
    const ids = ['id', 'render_id'].filter(key => Object.hasOwn(receipt, key)).map(key => receipt[key]);
    if (!ids.length || ids.some(id => typeof id !== 'string' || !id.trim() || id !== ids[0])) {
      throw new Error(invalid);
    }
    return renderFromDict(receipt);
  }

  private async postFlow(flowType: string, payload: Record<string, any>): Promise<Render> {
    const included = await this.hasIncludedRender();
    if (included && (flowType === 'audio-to-text' || flowType === 'text-to-speech')) {
      throw new Error('Included Render does not support audio flows. Use Voice for transcription or speech. No render submitted.');
    }
    const primary = included
      ? `/agents/flow/${flowType}`
      : `/api/flow/${flowType}`;
    return this.submitOnce(primary, payload);
  }

  private async getRender(renderId: string, status: boolean = false): Promise<any> {
    const suffix = status ? '/status' : '';
    const primary = (await this.hasIncludedRender())
      ? `/agents/flow/renders/${renderId}${suffix}`
      : `/api/flow/renders/${renderId}${suffix}`;
    try {
      return await this.http.get(primary);
    } catch (error) {
      if (primary.startsWith('/agents/flow/') && error instanceof APIError && (error.statusCode === 403 || error.statusCode === 404)) {
        return await this.http.get(`/api/flow/renders/${renderId}${suffix}`);
      }
      throw error;
    }
  }

  private async deleteRender(renderId: string): Promise<any> {
    const primary = (await this.hasIncludedRender())
      ? `/agents/flow/renders/${renderId}`
      : `/api/flow/renders/${renderId}`;
    try {
      return await this.http.delete(primary);
    } catch (error) {
      if (primary.startsWith('/agents/flow/') && error instanceof APIError && (error.statusCode === 403 || error.statusCode === 404)) {
        return await this.http.delete(`/api/flow/renders/${renderId}`);
      }
      throw error;
    }
  }

  /**
   * List all renders
   */
  async list(options?: {
    state?: string;
    template?: string;
    type?: string;
    tags?: string[];
  }): Promise<Render[]> {
    const params: Record<string, string> = {};
    if (options?.state) params.state = options.state;
    if (options?.template) params.template = options.template;
    if (options?.type) params.type = options.type;
    if (options?.tags?.length) {
      (params as unknown as Record<string, string | string[]>).tag = [...options.tags];
    }

    const path = (!options?.type || options.type === 'comfyui') && await this.hasIncludedRender()
      ? '/agents/flow/renders' : '/api/renders';
    const data = await this.http.get(path, params);
    const items = typeof data === 'object' && data.items ? data.items : data;
    return (items || []).map(renderFromDict);
  }

  /**
   * Get render details
   */
  async get(renderId: string): Promise<Render> {
    const data = await this.getRender(renderId);
    return renderFromDict(data);
  }

  /**
   * Create a new render
   */
  async create(
    params: Record<string, any>,
    renderType: string = 'comfyui',
    notifyUrl?: string,
    tags?: string[],
  ): Promise<Render> {
    const payload: any = {
      type: renderType,
      params,
    };
    if (notifyUrl) {
      payload.notify_url = notifyUrl;
    }
    if (tags?.length) {
      payload.tags = [...tags];
    }

    return this.submitOnce('/api/renders', payload);
  }

  /**
   * Cancel a render
   */
  async cancel(renderId: string): Promise<any> {
    return await this.deleteRender(renderId);
  }

  /**
   * Get render status (lightweight polling endpoint)
   */
  async status(renderId: string): Promise<RenderStatus> {
    const data = await this.getRender(renderId, true);
    return renderStatusFromDict(data);
  }

  async wait(
    renderId: string,
    options?: {
      timeoutMs?: number;
      pollIntervalMs?: number;
      queueGraceMs?: number;
      activeGraceMs?: number;
    },
  ): Promise<Render> {
    const timeoutMs = options?.timeoutMs ?? Renders.DEFAULT_WAIT_TIMEOUT;
    const pollIntervalMs = options?.pollIntervalMs ?? 5000;
    const queueGraceMs = options?.queueGraceMs ?? Renders.DEFAULT_QUEUE_GRACE;
    const activeGraceMs = options?.activeGraceMs ?? Renders.DEFAULT_ACTIVE_GRACE;

    let deadline = Date.now() + timeoutMs;
    let queueGraceUsed = false;
    let activeGraceUsed = false;

    while (true) {
      const render = await this.get(renderId);
      const state = (render.state || '').toLowerCase();
      if (state === 'completed' || state === 'failed' || state === 'cancelled') {
        return render;
      }

      const now = Date.now();
      if (now >= deadline) {
        const startedAt = this.parseRenderTimestamp(render.startedAt);
        if (!queueGraceUsed && (startedAt === null || startedAt === undefined)) {
          queueGraceUsed = true;
          deadline = now + queueGraceMs;
        } else if (!activeGraceUsed && startedAt !== null && startedAt !== undefined) {
          activeGraceUsed = true;
          deadline = Math.max(deadline, startedAt + activeGraceMs);
        } else {
          throw new Error(
            `Render did not complete within ${(timeoutMs / 1000).toFixed(0)}s ` +
            `(+${(queueGraceMs / 1000).toFixed(0)}s queue grace, +${(activeGraceMs / 1000).toFixed(0)}s active grace)`,
          );
        }
      }

      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }

  // =========================================================================
  // Flow endpoints - simplified interfaces
  // =========================================================================

  private parseRenderTimestamp(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') return value;
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      return Number.isNaN(parsed) ? null : parsed;
    }
    return null;
  }

  /** File identifiers are opaque resource segments. Ownership is checked by Orchestra. */
  static isFileId(value: unknown): value is string {
    return typeof value === 'string' && value !== '.' && value !== '..' && /^[A-Za-z0-9._~-]+$/.test(value);
  }

  /** Check named visual flow inputs before submission or a local CLI preview. */
  static validateFlowMedia(flowType: string, params: Record<string, unknown>): void {
    const ids = params.file_ids;
    let expected: string;
    let validCount: boolean;
    const count = Array.isArray(ids) ? ids.length : 0;
    switch (flowType) {
      case 'image-to-video': expected = 'one image'; validCount = count === 1; break;
      case 'image-to-image': expected = '1-3 images'; validCount = count >= 1 && count <= 3; break;
      case 'speaking-video': expected = 'image then audio'; validCount = count === 2; break;
      default: return;
    }
    if (!validCount || !Array.isArray(ids) ||
        !ids.every(Renders.isFileId) ||
        ['image_url', 'image_urls', 'audio_url'].some(key => params[key] != null)) {
      throw new Error(`${flowType} requires owned file_ids (${expected}); upload media first`);
    }
  }

  async flow(flowType: string, params: Record<string, any>): Promise<Render> {
    Renders.validateFlowMedia(flowType, params);
    // Filter out null/undefined values
    const payload: Record<string, any> = {};
    for (const [key, value] of Object.entries(params)) {
      if (value !== null && value !== undefined) {
        payload[key] = value;
      }
    }

    return this.postFlow(flowType, payload);
  }

  /**
   * Generate an image using Qwen Image 2.1
   */
  async textToImage(options: {
    prompt: string;
    negative?: string;
    width?: number;
    height?: number;
    notifyUrl?: string;
  }): Promise<Render> {
    return this.flow('text-to-image', {
      prompt: options.prompt,
      negative: options.negative,
      width: options.width,
      height: options.height,
      notify_url: options.notifyUrl,
    });
  }

  /**
   * Generate a video using LTX 2.3
   */
  async textToVideo(options: {
    prompt: string;
    negative?: string;
    width?: number;
    height?: number;
    notifyUrl?: string;
  }): Promise<Render> {
    return this.flow('text-to-video', {
      prompt: options.prompt,
      negative: options.negative,
      width: options.width,
      height: options.height,
      notify_url: options.notifyUrl,
    });
  }

  /**
   * Animate an image using LTX 2.3
   */
  async imageToVideo(options: {
    prompt: string;
    /** One owned image ID. */
    fileIds: string[];
    imageUrl?: never;
    negative?: string;
    width?: number;
    height?: number;
    notifyUrl?: string;
  }): Promise<Render> {
    return this.flow('image-to-video', {
      prompt: options.prompt,
      image_url: options.imageUrl,
      file_ids: options.fileIds,
      negative: options.negative,
      width: options.width,
      height: options.height,
      notify_url: options.notifyUrl,
    });
  }

  /**
   * Generate an image-and-audio-driven video using LTX 2.3
   */
  async speakingVideo(options: {
    prompt: string;
    /** Owned image ID followed by owned audio ID. */
    fileIds: string[];
    imageUrl?: never;
    audioUrl?: never;
    negative?: string;
    length?: number;
    width?: number;
    height?: number;
    notifyUrl?: string;
  }): Promise<Render> {
    return this.flow('speaking-video', {
      prompt: options.prompt,
      image_url: options.imageUrl,
      audio_url: options.audioUrl,
      file_ids: options.fileIds,
      negative: options.negative,
      length: options.length,
      width: options.width,
      height: options.height,
      notify_url: options.notifyUrl,
    });
  }

  /**
   * Transform images using Qwen Image 2.1 Edit
   */
  async imageToImage(options: {
    prompt: string;
    /** One to three owned image IDs, main image first. */
    fileIds: string[];
    imageUrls?: never;
    negative?: string;
    width?: number;
    height?: number;
    notifyUrl?: string;
  }): Promise<Render> {
    return this.flow('image-to-image', {
      prompt: options.prompt,
      image_urls: options.imageUrls,
      file_ids: options.fileIds,
      negative: options.negative,
      width: options.width,
      height: options.height,
      notify_url: options.notifyUrl,
    });
  }

  /**
   * Transcribe audio/video to text using WhisperX
   */
  async audioToText(options: {
    audioUrl?: string;
    fileIds?: string[];
    notifyUrl?: string;
  }): Promise<Render> {
    return this.flow('audio-to-text', {
      audio_url: options.audioUrl,
      file_ids: options.fileIds,
      notify_url: options.notifyUrl,
    });
  }

  /**
   * Generate speech from text using Qwen3-TTS
   */
  async textToSpeech(options: {
    text: string;
    mode?: string;
    language?: string;
    speaker?: string;
    style?: string;
    modelSize?: string;
    voiceDescription?: string;
    refAudioUrl?: string;
    fileIds?: string[];
    refText?: string;
    useXvectorOnly?: boolean;
    notifyUrl?: string;
  }): Promise<Render> {
    return this.flow('text-to-speech', {
      text: options.text,
      mode: options.mode,
      language: options.language,
      speaker: options.speaker,
      style: options.style,
      model_size: options.modelSize,
      voice_description: options.voiceDescription,
      ref_audio_url: options.refAudioUrl,
      file_ids: options.fileIds,
      ref_text: options.refText,
      use_xvector_only: options.useXvectorOnly,
      notify_url: options.notifyUrl,
    });
  }
}
