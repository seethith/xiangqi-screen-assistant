export class AnalysisEngine {
  constructor(onEvent, { forceWasm = false } = {}) {
    this.onEvent = onEvent;
    this.forceWasm = forceWasm;
    this.worker = null;
    this.unsubNative = null;
    this.backend = null;
    this.seq = 0;
    this.ready = false;
    this.boot = null;
    this.searching = false;
  }

  async init(nnue = false, threads = 1) {
    if (this.ready) return;
    if (this.boot) return this.boot;

    const api = !this.forceWasm && globalThis.desktopAPI?.engineAnalyze ? globalThis.desktopAPI : null;
    if (api) {
      this.boot = (async () => {
        const cfg = await api.engineConfig();
        if (cfg?.available) {
          this.backend = 'native';
          this.unsubNative?.();
          this.unsubNative = api.onEngineEvent(data => {
            if (data.id === undefined || data.id === this.seq) {
              if (data.type === 'done' || data.type === 'error') this.searching = false;
              this.onEvent(data);
            }
          });
          this.ready = true;
          return;
        }
        // No native binary on this platform/arch: fall back to WASM worker cleanly.
        this.boot = null;
        return this.initWasm(nnue, threads);
      })().catch(err => {
        this.boot = null;
        throw err;
      });
      return this.boot;
    }

    return this.initWasm(nnue, threads);
  }

  initWasm(nnue = false, threads = 1) {
    if (this.ready && this.backend === 'wasm') return Promise.resolve();
    if (this.boot) return this.boot;
    this.backend = 'wasm';
    this.onEvent({ type: 'status', text: '正在加载本地引擎与模型…' });
    this.boot = new Promise((resolve, reject) => {
      this.worker = new Worker('/analysis-worker.js');
      const timer = setTimeout(() => fail('引擎加载超时，请检查网络后重试。'), 45000);
      const fail = text => {
        clearTimeout(timer);
        this.worker?.terminate();
        this.worker = null;
        this.backend = null;
        this.ready = false;
        this.boot = null;
        reject(Error(text));
      };
      this.worker.onerror = e => {
        if (!this.ready) {
          fail(e.message || '引擎未能启动。');
        } else {
          this.searching = false;
          this.onEvent({ type: 'error', text: '计算中断，请重试。' });
          this.reset();
        }
      };
      this.worker.onmessage = ({ data }) => {
        if (data.type === 'ready') {
          clearTimeout(timer);
          this.ready = true;
          resolve();
        } else if (data.type === 'error' && !this.ready) {
          fail(data.text);
        }
        if (data.id === undefined || data.id === this.seq) {
          if (data.type === 'done' || data.type === 'error') this.searching = false;
          this.onEvent(data);
        }
      };
      this.worker.postMessage({
        type: 'init',
        enhanced: globalThis.crossOriginIsolated && typeof SharedArrayBuffer === 'function',
        nnue,
        threads,
      });
    });
    return this.boot;
  }

  async analyze(position, options) {
    const id = ++this.seq;
    await this.init(options.strength === 'enhanced', options.threads || 1);
    if (id !== this.seq) return;
    this.searching = true;
    if (this.backend === 'native') {
      await globalThis.desktopAPI.engineAnalyze({ id, ...position, ...options });
      return id;
    }
    this.worker.postMessage({ type: 'analyze', id, ...position, ...options });
    return id;
  }

  stop() {
    this.seq++;
    this.searching = false;
    if (this.backend === 'native') {
      globalThis.desktopAPI?.engineStop?.().catch(() => {});
      return;
    }
    this.worker?.postMessage({ type: 'stop' });
  }

  reset() {
    this.stop();
    if (this.backend === 'native') {
      this.unsubNative?.();
      this.unsubNative = null;
      globalThis.desktopAPI?.engineReset?.().catch(() => {});
    }
    this.worker?.terminate();
    this.worker = null;
    this.backend = null;
    this.ready = false;
    this.boot = null;
  }
}
