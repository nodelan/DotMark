type ModelState = 'available' | 'downloadable' | 'downloading' | 'unavailable';

type ModelSession = {
  prompt(input: string, options: { responseConstraint: object; signal: AbortSignal }): Promise<string>;
  destroy(): void;
};

type BrowserModel = {
  availability(): Promise<ModelState>;
  create(options: {
    signal: AbortSignal;
    monitor?: (target: EventTarget) => void;
  }): Promise<ModelSession>;
};

const environment = window as Window & { LanguageModel?: BrowserModel };
const run = document.querySelector<HTMLButtonElement>('#run-ai')!;
const cancel = document.querySelector<HTMLButtonElement>('#cancel-ai')!;
const output = document.querySelector<HTMLElement>('#ai-output')!;
const attempts = 5;
const blockIds = ['B1', 'B2'];
const constraint = {
  type: 'object',
  properties: {
    points: {
      type: 'array',
      minItems: 2,
      maxItems: 2,
      items: {
        type: 'object',
        properties: {
          blockId: { type: 'string', enum: blockIds },
          point: { type: 'string' },
        },
        required: ['blockId', 'point'],
      },
    },
  },
  required: ['points'],
};
const prompt = `Write one short point for each source block. Cite each block exactly once.
[B1] Ferns reproduce by spores instead of seeds.
[B2] Mosses absorb water through their surfaces.`;

function validResult(value: unknown): boolean {
  if (!value || typeof value !== 'object' || !('points' in value)) return false;
  if (!Array.isArray(value.points) || value.points.length !== blockIds.length) return false;
  const cited = new Set<string>();
  for (const point of value.points as unknown[]) {
    if (!point || typeof point !== 'object' || !('blockId' in point) || !('point' in point)) return false;
    if (typeof point.blockId !== 'string' || !blockIds.includes(point.blockId)) return false;
    if (typeof point.point !== 'string' || !point.point.trim()) return false;
    cited.add(point.blockId);
  }
  return cited.size === blockIds.length;
}

export async function restoreModelProbe(): Promise<void> {
  const model = environment.LanguageModel;
  if (!model) {
    output.textContent = '此浏览器环境没有 Prompt API';
    return;
  }

  let controller: AbortController | undefined;
  cancel.onclick = () => controller?.abort();
  let availability: ModelState;
  try {
    availability = await model.availability();
    output.textContent = `模型状态 ${availability}`;
  } catch (error) {
    output.textContent = `检查失败 · ${String(error)}`;
    return;
  }

  if (availability === 'unavailable') return;
  run.disabled = false;
  run.onclick = () => {
    controller = new AbortController();
    const { signal } = controller;
    run.disabled = true;
    cancel.disabled = false;
    output.textContent = '正在初始化模型…';

    // Start the first session during the click so Chrome can use transient activation.
    const result = model.create({
      signal,
      monitor(target) {
        target.addEventListener('downloadprogress', (event) => {
          if (event instanceof ProgressEvent) {
            output.textContent = `模型下载 ${Math.round(event.loaded * 100)}%`;
          }
        });
      },
    });

    void verifyModel(model, result, signal).catch((error: unknown) => {
      output.textContent = signal.aborted ? '测试已停止' : `运行失败 · ${String(error)}`;
    }).finally(() => {
      controller = undefined;
      run.disabled = false;
      cancel.disabled = true;
    });
  };
}

async function verifyModel(model: BrowserModel, first: Promise<ModelSession>, signal: AbortSignal): Promise<void> {
  let passed = 0;
  const results: string[] = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    output.textContent = `正在运行 ${attempt}/${attempts}…\n${results.join('\n')}`;
    const session = await (attempt === 1 ? first : model.create({ signal }));
    const start = performance.now();
    try {
      const response = await session.prompt(prompt, { responseConstraint: constraint, signal });
      const valid = validResult(JSON.parse(response) as unknown);
      if (valid) passed++;
      results.push(`${attempt}. ${valid ? '通过' : '字段或来源编号不符'} · ${Math.round(performance.now() - start)} ms\n${response}`);
    } catch (error) {
      if (signal.aborted) throw error;
      results.push(`${attempt}. 失败 · ${String(error)}`);
    } finally {
      session.destroy();
    }
  }
  output.textContent = `结构化输出 ${passed}/${attempts} 通过\n\n${results.join('\n\n')}`;
}
