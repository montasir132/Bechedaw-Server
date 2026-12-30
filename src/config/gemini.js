// Gemini (Google AI) configuration — backend only. The key is NEVER sent to
// the client and never appears in responses; if it is missing the assistant
// falls back to its local knowledge base instead of failing.
import "dotenv/config";

const key = process.env.GEMINI_API_KEY?.trim() || null;
// Overridable so a deprecated default model can be swapped without a code change.
const model = process.env.GEMINI_MODEL?.trim() || "gemini-2.5-flash";

export const geminiConfigured = Boolean(key);

/** One HTTPS call to Gemini's generateContent. Throws on any HTTP/API error. */
export const generateContent = async ({ systemInstruction, contents }) => {
    if (!key) throw new Error("GEMINI_API_KEY is not set");

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemInstruction }] },
            contents,
            generationConfig: { temperature: 0.4, maxOutputTokens: 600 },
            safetySettings: [],
        }),
        signal: AbortSignal.timeout(20_000),
    });

    if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`Gemini HTTP ${res.status}: ${detail.slice(0, 200)}`);
    }
    const json = await res.json();
    const text = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("").trim();
    if (!text) throw new Error(`Gemini returned no text (${json.promptFeedback?.blockReason ?? "empty candidate"})`);
    return text;
};
