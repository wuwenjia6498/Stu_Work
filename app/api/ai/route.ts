import { NextRequest, NextResponse } from "next/server";

/** 精细评语（Gemini Pro 思考）约需 30-60 秒，放宽部署平台的函数超时 */
export const maxDuration = 120;

// ============================================================
// AI 模型配置（硬编码，不放入 .env.local）
// ============================================================

const AI_BASE_URL = "https://api.aihubmix.com/v1";

/**
 * 模型候选名单：按顺序尝试，前一个下线或出错就自动换下一个，避免单个模型下线导致功能不可用。
 * （aihubmix 已多次下线模型：gemini-2.5-flash、gemini-2.5-pro 都曾直接 404）
 *
 * - gpt-chat-latest 是 OpenAI 的浮动名，换代后自动指向新模型，不会下线；
 *   但带版本号的 gpt-5.x-chat-latest 照样会下线，不要用。
 *   它不接受自定义 temperature / reasoning_effort，调用时不传。
 * - Gemini 用 reasoning_effort: minimal 关闭思考，响应更快且 token 全用于输出。
 */
const OCR_MODELS = [
  // 手写识别 Gemini 明显更准（实测能略过老师红笔批注），约 4s；GPT 会把批注一起抄进去，只做兜底
  // 2026-12-08 起 gemini-3.5-flash 带图片请求在 aihubmix 一律 403，改用 3.8 打头
  "gemini-3.8-flash",
  "gemini-3.5-flash",
  "gpt-chat-latest",
];

/** 精细模式：Pro 模型保留思考，对习作理解更深入、评语更细致贴切，但约需 30-60 秒；不可用时退回 GPT */
const COMMENT_MODELS_QUALITY = [
  "gemini-3.1-pro-preview",
  "gpt-chat-latest",
];

const COMMENT_MODELS = [
  // 50-80 字评语不需要推理；GPT 浮动名约 3s，不怕下线
  "gpt-chat-latest",
  "gemini-3.8-flash",
  "gemini-3.5-flash",
];

/**
 * 评语的开头 / 结尾写法，每次随机各抽一种。
 * gpt-chat-latest 不接受 temperature，同样的提示词会反复写出同一套模板
 * （"你通过……写出了……如果能再加入……会更生动"），加盟商反馈千篇一律，
 * 所以由代码随机指定结构，让每份评语的写法不同。
 */
const COMMENT_OPENINGS = [
  "开头直接引用习作里最打动你的一句原话",
  "开头先说孩子在文中流露的情感或想法",
  "开头先点出这篇习作最突出的一个写作亮点（如用词、动作、对话、想象）",
  "开头直接称呼孩子，像当面聊天一样回应文中的某件事",
];
/** 只有填了课程书目时才可用，避免看图写话时编造书名 */
const COMMENT_OPENING_WITH_BOOK = "开头先把习作和课程书目联系起来";
const COMMENT_ENDINGS = [
  "给一条针对这篇习作内容的具体小建议，用一句话说清可以补写什么",
  "用一句话表达对孩子下一篇习作的期待，要和本文内容有关",
  "落在孩子身上一个值得肯定的品质或能力，不提建议",
];

function pickRandom<T>(list: T[]): T {
  return list[Math.floor(Math.random() * list.length)];
}

/**
 * 单个模型的最长等待时间。aihubmix 上 Gemini Pro 波动很大（实测 17-130 秒），
 * 超时就换下一个模型，保证总耗时在 maxDuration 内且老师不会一直干等。
 */
const MODEL_TIMEOUT_MS = 75_000;

/**
 * 这些错误换模型也没用（key 无效或被封 / 余额不足 / 图片过大），直接返回。
 * 注意不含 403：aihubmix 的 403 是单个模型的上游通道故障（2026-12-08 实测
 * gemini-3.5-flash 带图片一律 403，文字请求正常），应该换下一个模型。
 */
const NO_FALLBACK_STATUS = new Set([401, 402, 413]);

/**
 * 被上游安全审核拦截时的提示。
 * aihubmix 只要命中一次内容安全审核就会直接封禁整个 Key（2026-12-07 实际发生过，
 * 一张手写稿照片被 Gemini 判为敏感 → Key 被封 → 之后全部 401），
 * 所以命中后绝不能换模型重发同一份内容，直接停下并让老师处理图片。
 */
const CONTENT_FILTER_MESSAGES: Record<string, string> = {
  ocr: "这张图片被 AI 安全审核拦截，未能识别。请把照片裁切到只含文字的区域（不要拍到人脸或其他图案）后再试；同一张图请勿反复提交，以免服务被封禁。",
  comment: "习作内容被 AI 安全审核拦截，未能生成评语。请检查正文中是否有容易被误判的词句，修改后再试。",
};

/** 上游返回的错误文本是否表示内容安全拦截（各家措辞不同，宽松匹配） */
const CONTENT_POLICY_PATTERN = /content[_ ]?(filter|policy|safety|management)|safety|moderation|prohibited|blocked|sensitive|violat/i;

/** 按状态码给出老师看得懂的错误提示 */
function friendlyError(status: number): string {
  if (status === 401) {
    return "AI 服务密钥无效或已被封禁，请联系管理员到 aihubmix 后台检查 API Key（风控记录）。";
  }
  if (status === 402) return "AI 服务账户余额不足，请联系管理员充值。";
  if (status === 413) return "图片过大，请减少图片数量或换更小的照片后重试。";
  if (status === 429) return "AI 服务请求过于频繁，请稍等一会儿再试。";
  return `AI 服务请求失败 (${status})，请稍后重试。`;
}

/**
 * 统一 AI 请求接口
 * 支持两种请求类型：
 *   - type: "ocr"     → 图片 OCR 识别（多模态）
 *   - type: "comment" → AI 生成评语（纯文本）
 */
export async function POST(request: NextRequest) {
  try {
    const apiKey = process.env.AIHUBMIX_API_KEY;
    if (!apiKey || apiKey === "your_api_key_here") {
      return NextResponse.json(
        { error: "未配置 AIHUBMIX_API_KEY，请在 .env.local 中设置" },
        { status: 500 }
      );
    }

    const body = await request.json();
    const { type } = body;

    let messages: Array<Record<string, unknown>>;
    let models: string[];
    let maxTokens: number;
    let temperature: number;
    /** 仅对 Gemini 生效；不设则使用模型默认的思考强度 */
    let reasoningEffort: string | undefined;

    if (type === "ocr") {
      // ---- 多模态请求：图片 OCR（快速模型，支持多图） ----
      // 兼容两种格式：单图 imageBase64（string）或多图 imageBase64List（string[]）
      const { imageBase64, imageBase64List } = body as {
        type: string;
        imageBase64?: string;
        imageBase64List?: string[];
      };

      // 统一转为数组
      const images: string[] = imageBase64List && imageBase64List.length > 0
        ? imageBase64List
        : (imageBase64 ? [imageBase64] : []);

      console.log(`[OCR] 收到 ${images.length} 张图片，imageBase64List=${!!imageBase64List}, imageBase64=${!!imageBase64}`);

      if (images.length === 0) {
        return NextResponse.json({ error: "缺少图片数据" }, { status: 400 });
      }
      if (images.length > 5) {
        return NextResponse.json({ error: "最多支持 5 张图片" }, { status: 400 });
      }

      // 根据图片数量选择不同提示词
      const promptText = images.length === 1
        ? "请完整识别并提取这张图片中的所有手写文字，从头到尾不要遗漏任何内容。忽略涂抹修改的部分。直接输出识别到的纯文本内容，不要有任何多余的解释、总结或省略。必须输出完整全文。"
        : `以下是一份手写稿的 ${images.length} 张照片（按页码顺序排列）。请完整识别并提取所有页面中的手写文字，按顺序拼接输出。忽略涂抹修改的部分。直接输出识别到的纯文本内容，不要有任何多余的解释、总结或省略。必须输出完整全文。`;

      messages = [
        {
          role: "user",
          content: [
            { type: "text", text: promptText },
            // 按顺序插入所有图片
            ...images.map((img) => ({
              type: "image_url",
              image_url: { url: img },
            })),
          ],
        },
      ];
      models = OCR_MODELS;
      // 多图时适当增大 token 上限
      maxTokens = images.length > 1 ? 8192 : 4096;
      temperature = 0;
      reasoningEffort = "minimal";

    } else if (type === "comment") {
      // ---- 纯文本请求：生成评语 ----
      const { content, studentInfo, bookTitle, mainTitle, mode } = body as {
        type: string;
        content: string;
        studentInfo: string;
        bookTitle?: string;
        mainTitle?: string;
        mode?: "fast" | "quality";
      };
      if (!content) {
        return NextResponse.json({ error: "缺少习作正文" }, { status: 400 });
      }

      // 根据是否有课程书目，构建不同的背景信息
      const hasBook = bookTitle && bookTitle.trim();
      const contextInfo = hasBook
        ? `课程书目：${bookTitle}\n习作标题：${mainTitle || "未提供"}`
        : `习作类型：看图写话\n习作标题：${mainTitle || "未提供"}`;

      const opening = pickRandom(
        hasBook ? [...COMMENT_OPENINGS, COMMENT_OPENING_WITH_BOOK] : COMMENT_OPENINGS
      );
      const ending = pickRandom(COMMENT_ENDINGS);

      const prompt = `你是一位有十几年经验的资深儿童阅读指导老师，正在给学生的习作写评语。评语会印在海报上给家长看，每个孩子都应该读到只属于自己的评语。

要求：
1. 严格控制在60-80个汉字（含标点），一段话，语气温暖、具体，符合学生年级。
2. 必须引用或点出习作里的一个具体词句、情节或细节（加引号），让人一看就知道是写给这篇习作的。
3. 本次评语${opening}。
4. 结尾${ending}。
5. 禁止使用套话：「语言通顺」「内容完整」「条理清楚」「写得很清楚」「会更生动」「会更有趣」「期待你下次再写写」「继续加油」「老师为你点赞」「你真棒」「继续努力」等。
6. 只依据下面提供的信息，不要编造书名、人物或情节。称呼孩子时只能用学员信息里的名字；学员信息里没有名字就用"你"。
7. 只输出评语正文，不要标题、引号包裹或任何解释。

年级/学员信息：${studentInfo || "未提供"}
${contextInfo}
习作内容：${content}`;

      messages = [{ role: "user", content: prompt }];
      temperature = 0.7;
      if (mode === "quality") {
        models = COMMENT_MODELS_QUALITY;
        // 思考过程也占 max_tokens，给足余量避免评语被截断
        maxTokens = 8192;
        reasoningEffort = undefined;
      } else {
        models = COMMENT_MODELS;
        maxTokens = 2048;
        reasoningEffort = "minimal";
      }

    } else {
      return NextResponse.json(
        { error: "无效的请求类型，支持 ocr / comment" },
        { status: 400 }
      );
    }

    // 按候选名单依次调用 OpenAI 兼容格式的 API，失败自动换下一个模型
    let response: Response | null = null;
    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      const isGpt = model.startsWith("gpt-");
      const isLast = i === models.length - 1;
      try {
        response = await fetch(`${AI_BASE_URL}/chat/completions`, {
          // 最后一个候选不设超时，尽量拿到结果
          ...(isLast ? {} : { signal: AbortSignal.timeout(MODEL_TIMEOUT_MS) }),
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            messages,
            max_tokens: maxTokens,
            // GPT 浮动名只接受默认参数；Gemini 定温度，并按请求类型决定是否关闭思考
            ...(isGpt
              ? {}
              : { temperature, ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}) }),
          }),
        });
      } catch (err) {
        if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
          console.error(`[AI] ${type} 模型 ${model} 超过 ${MODEL_TIMEOUT_MS / 1000} 秒未响应，换下一个`);
          response = null;
          continue;
        }
        throw err;
      }

      if (response.ok) {
        if (i > 0) console.warn(`[AI] ${type} 主模型不可用，已改用备用模型 ${model}`);
        break;
      }

      const errorText = await response.text();
      console.error(`[AI] ${type} 模型 ${model} 响应错误:`, response.status, errorText);
      // 内容安全拦截：换模型重发同样的内容只会再触发一次风控，直接停
      if (response.status === 400 && CONTENT_POLICY_PATTERN.test(errorText)) {
        return NextResponse.json(
          { error: CONTENT_FILTER_MESSAGES[type], blocked: true },
          { status: 422 }
        );
      }
      if (NO_FALLBACK_STATUS.has(response.status)) break;
    }

    if (!response || !response.ok) {
      const status = response?.status ?? 500;
      return NextResponse.json({ error: friendlyError(status) }, { status });
    }

    const data = await response.json();
    const choice = data?.choices?.[0];
    const resultText = choice?.message?.content?.trim() || "";
    const finishReason = choice?.finish_reason;

    // 上游以 200 + finish_reason=content_filter 的形式拦截（实测 Gemini 就是这样，输出为空）
    if (finishReason === "content_filter") {
      console.error(`[AI] ${type} 被内容安全审核拦截，已停止，不换模型重试`);
      return NextResponse.json(
        { error: CONTENT_FILTER_MESSAGES[type], blocked: true },
        { status: 422 }
      );
    }

    // 如果因 token 超限被截断，返回已有内容并附带警告
    if (finishReason === "length") {
      return NextResponse.json({
        result: resultText,
        warning: "内容较长，识别结果可能不完整，请检查并手动补全。",
      });
    }

    return NextResponse.json({ result: resultText });

  } catch (error) {
    console.error("AI 接口异常:", error);
    return NextResponse.json(
      { error: "服务器内部错误，请稍后重试" },
      { status: 500 }
    );
  }
}
