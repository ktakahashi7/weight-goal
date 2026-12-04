// 目標体重アプリ用 AI中継サーバー（Cloudflare Workers）
// アプリから写真を受け取り、OpenAI に送って結果(JSON)を返します。
// OpenAI のキーはここ（Cloudflare の「シークレット」）にだけ置き、アプリには書きません。
//
// Cloudflare の設定画面で、次の値を登録してください（Settings → Variables and Secrets）
//   OPENAI_API_KEY  … OpenAI の APIキー（種類：Secret）
//   APP_KEY         … アプリと共通の合言葉。自分で決めた英数字（種類：Secret）
//   ALLOWED_ORIGIN  … アプリのアドレス 例 https://ユーザー名.github.io （種類：Text）
//   MODEL           … 使うモデル名（省略時は下の DEFAULT_MODEL）（種類：Text）

const DEFAULT_MODEL = 'gpt-5.4-mini';

const PROMPTS = {
  meal: `あなたは日本の管理栄養士です。写真の食事について、写っている料理ごとに量とカロリー、たんぱく質・脂質・炭水化物(g)を推定してください。
日本の一般的な1人前を基準にし、器の大きさや残し方も考慮してください。食べ物が写っていない場合は items を空にして comment で伝えてください。
利用者は66歳男性で、筋肉を落とさずに減量中です。comment には、この食事のよい点と改善点を合わせて60字以内で、やさしい日本語で書いてください。
次のJSONだけを返してください:
{"items":[{"name":"料理名","amount":"量の目安","kcal":0,"protein":0,"fat":0,"carb":0}],"total":{"kcal":0,"protein":0,"fat":0,"carb":0},"comment":"","confidence":"高|中|低"}`,
  body: `写真は体組成計（タニタなど）の印字結果です。印字されている数値を正確に読み取ってください。推測はせず、読めない項目は null にしてください。
測定日は YYYY-MM-DD 形式にしてください。次のJSONだけを返してください:
{"date":"YYYY-MM-DD","w":0,"fatPct":0,"fatKg":0,"leanKg":0,"muscleKg":0,"waterPct":0,"bone":0,"bmr":0,"visceral":0,"bmi":0}
対応: w=体重, fatPct=体脂肪率, fatKg=脂肪量, leanKg=除脂肪量, muscleKg=筋肉量, waterPct=体水分率, bone=推定骨量, bmr=基礎代謝量, visceral=内臓脂肪レベル, bmi=BMI`
};

function cors(env, origin) {
  const allowed = (env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
  const ok = allowed.length === 0 || allowed.includes(origin);
  return {
    'Access-Control-Allow-Origin': ok ? origin : allowed[0] || '',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-App-Key',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}
function json(data, status, headers) {
  return new Response(JSON.stringify(data), { status, headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' } });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const h = cors(env, origin);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
    if (request.method !== 'POST') return json({ error: 'POSTで送ってください' }, 405, h);

    if (!env.APP_KEY || request.headers.get('X-App-Key') !== env.APP_KEY) {
      return json({ error: '合言葉が違います' }, 401, h);
    }
    if (!env.OPENAI_API_KEY) return json({ error: 'サーバーにOpenAIのキーが設定されていません' }, 500, h);

    let body;
    try { body = await request.json(); } catch (e) { return json({ error: '送信データが読めません' }, 400, h); }
    const prompt = PROMPTS[body.kind];
    if (!prompt) return json({ error: '種類(kind)が不正です' }, 400, h);
    if (typeof body.image !== 'string' || !body.image.startsWith('data:image/')) return json({ error: '画像がありません' }, 400, h);
    if (body.image.length > 3_000_000) return json({ error: '画像が大きすぎます' }, 413, h);

    const userText = body.note ? `補足：${String(body.note).slice(0, 200)}` : '写真を分析してください。';
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: env.MODEL || DEFAULT_MODEL,
        response_format: { type: 'json_object' },
        max_completion_tokens: 4000,
        messages: [
          { role: 'system', content: prompt },
          { role: 'user', content: [
            { type: 'text', text: userText },
            { type: 'image_url', image_url: { url: body.image, detail: 'high' } }
          ] }
        ]
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data && data.error && data.error.message ? data.error.message : 'OpenAIの呼び出しに失敗しました';
      return json({ error: msg }, 502, h);
    }
    const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    try {
      return json({ result: JSON.parse(text), model: data.model, usage: data.usage }, 200, h);
    } catch (e) {
      return json({ error: 'AIの返答を読み取れませんでした', raw: String(text).slice(0, 500) }, 502, h);
    }
  }
};
