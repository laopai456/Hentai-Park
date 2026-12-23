import { Readable } from 'node:stream';
import { createHlsResourceUnwrapStream, unwrapHlsResource } from '@hentai-park/source-host';
export { unwrapHlsResource } from '@hentai-park/source-host';

const invalid = () =>
  Object.assign(new Error('Invalid media envelope'), {
    code: 'PARSE',
    statusCode: 502,
    publicError: true,
    causeCategory: 'source',
    retryable: false,
  });

export function sniffSegmentMime(sample: Uint8Array): string | undefined {
  if (sample.length >= 4 && sample[0] === 0x47 && (sample.length < 189 || sample[188] === 0x47)) {
    return 'video/mp2t';
  }
  if (sample.length >= 8) {
    const box = Buffer.from(sample.subarray(4, 8)).toString('ascii');
    if (box === 'ftyp' || box === 'styp' || box === 'moof') {
      return 'video/mp4';
    }
  }
  if (
    (sample.length >= 3 && sample[0] === 0x49 && sample[1] === 0x44 && sample[2] === 0x33) ||
    (sample.length >= 2 && sample[0] === 0xff && (sample[1]! & 0xf6) === 0xf0)
  ) {
    return 'audio/aac';
  }
  return undefined;
}

/** Inspect a bounded prefix without buffering ordinary MP4/Range streams. */
export async function unwrapMediaResponse(
  response: Response,
  maxBytes: number,
  hlsBinary = false,
): Promise<Response> {
  if (!response.body || !response.ok) return response;
  const reader = response.body.getReader();
  const prefix: Uint8Array[] = [];
  let length = 0;
  try {
    while (length < 192) {
      const next = await reader.read();
      if (next.done) break;
      prefix.push(next.value);
      length += next.value.length;
    }
    // 前缀重放 + 继续从已锁的 reader 拉取：信封与透传分支共用的源流
    const replay = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of prefix) controller.enqueue(chunk);
        },
        async pull(controller) {
          try {
            const next = await reader.read();
            if (next.done) {
              reader.releaseLock();
              controller.close();
            } else {
              controller.enqueue(next.value);
            }
          } catch (error) {
            controller.error(error);
          }
        },
        async cancel(reason) {
          await reader.cancel(reason);
          reader.releaseLock();
        },
      });
    const head = Buffer.concat(prefix);
    if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
      // 信封：流式解包（块头解析 + 流式 inflate），首字节不等整段缓冲；拿首个解出块嗅探类型
      const unwrapped = Readable.fromWeb(replay() as unknown as import('node:stream/web').ReadableStream).pipe(
        createHlsResourceUnwrapStream(maxBytes),
      );
      const iterator = unwrapped[Symbol.asyncIterator]();
      const first = await iterator.next();
      if (first.done || !first.value?.length) {
        unwrapped.destroy();
        throw invalid();
      }
      const headers = new Headers(response.headers);
      headers.delete('content-length');
      headers.set('content-type', sniffSegmentMime(first.value) ?? 'application/octet-stream');
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(first.value);
        },
        async pull(controller) {
          try {
            const next = await iterator.next();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          } catch (error) {
            controller.error(error);
          }
        },
        cancel() {
          unwrapped.destroy();
        },
      });
      const result = new Response(body, { status: response.status, headers });
      Object.defineProperty(result, 'url', { value: response.url });
      return result;
    }

    const headers = new Headers(response.headers);
    if (hlsBinary) {
      const currentType = (headers.get('content-type') ?? '').toLowerCase();
      const sniffed = sniffSegmentMime(head);
      if (sniffed && (!currentType || /^(?:text\/|application\/octet-stream|binary\/octet-stream|image\/)/i.test(currentType))) {
        headers.set('content-type', sniffed);
      } else if (/^(?:text\/html|text\/plain)/i.test(currentType)) {
        const sample = head.subarray(0, Math.min(head.length, 512));
        let binary = sample.some((byte) => byte < 32 && ![9, 10, 13].includes(byte));
        try {
          new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: true });
        } catch {
          binary = true;
        }
        if (binary) headers.set('content-type', sniffed ?? 'application/octet-stream');
      }
    }

    const result = new Response(replay(), { status: response.status, headers });
    Object.defineProperty(result, 'url', { value: response.url });
    return result;
  } catch (error) {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    throw error;
  }
}
