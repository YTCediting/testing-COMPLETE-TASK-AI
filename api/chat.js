export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const jsonError = (status, error, details) =>
    res.status(status).json({
      error,
      ...(details ? { details: String(details).slice(0, 2500) } : {})
    });

  const extractDataUrl = (value, fallbackMime) => {
    if (typeof value !== "string" || !value) return null;

    const match = value.match(/^data:([^;,]+)?;base64,([\s\S]+)$/i);
    if (match) {
      return {
        mimeType: match[1] || fallbackMime || "application/octet-stream",
        data: match[2].replace(/\s/g, "")
      };
    }

    // Also accept raw base64 strings if the frontend sends those.
    return {
      mimeType: fallbackMime || "application/octet-stream",
      data: value.replace(/\s/g, "")
    };
  };

  const getErrorMessage = (payload, raw) =>
    payload?.error?.message ||
    payload?.error?.details ||
    payload?.message ||
    raw ||
    "Unknown provider error";

  try {
    const body = req.body || {};
    const message = String(body.message || "").trim();
    const attachments = Array.isArray(body.attachments)
      ? body.attachments.slice(0, 5)
      : [];

    if (!message && attachments.length === 0) {
      return jsonError(400, "Message or attachment is required.");
    }

    const geminiKey = process.env.GEMINI_API_KEY;
    const openRouterKey =
      process.env.OPENROUTER_API_KEY || process.env.AI_API_KEY;

    const geminiModel = String(
      process.env.GEMINI_MODEL ||
      (String(body.model || "").startsWith("gemini-")
        ? body.model
        : "gemini-3.8-flash")
    ).trim();

    const openRouterBaseUrl = (
      process.env.AI_BASE_URL || "https://openrouter.ai/api/v1"
    ).replace(/\/+$/, "");

    const openRouterModel = String(
      process.env.OPENROUTER_MODEL ||
      process.env.AI_MODEL ||
      "google/gemma-4-26b-a4b-it:free"
    ).trim();

    // Build a shared text prompt and attachment list.
    const textFileParts = [];
    const geminiParts = [];
    const openRouterParts = [];

    if (message) {
      geminiParts.push({ text: message });
      openRouterParts.push({ type: "text", text: message });
    }

    let usableAttachments = 0;

    for (const attachment of attachments) {
      if (!attachment) continue;

      const name = String(attachment.name || "file");
      const type = String(attachment.type || "").toLowerCase();
      const data = attachment.data;

      if (
        type.startsWith("image/") &&
        typeof data === "string" &&
        data
      ) {
        const parsed = extractDataUrl(data, type);
        if (parsed) {
          usableAttachments++;
          geminiParts.push({
            inlineData: {
              mimeType: parsed.mimeType,
              data: parsed.data
            }
          });
          openRouterParts.push({
            type: "image_url",
            image_url: {
              url: data.startsWith("data:")
                ? data
                : `data:${parsed.mimeType};base64,${parsed.data}`
            }
          });
        }
        continue;
      }

      if (
        (type === "application/pdf" || name.toLowerCase().endsWith(".pdf")) &&
        typeof data === "string" &&
        data
      ) {
        const parsed = extractDataUrl(data, "application/pdf");
        if (parsed) {
          usableAttachments++;
          geminiParts.push({
            inlineData: {
              mimeType: "application/pdf",
              data: parsed.data
            }
          });
          openRouterParts.push({
            type: "file",
            file: {
              filename: name,
              file_data: data.startsWith("data:")
                ? data
                : `data:application/pdf;base64,${parsed.data}`
            }
          });
        }
        continue;
      }

      if (typeof attachment.text === "string" && attachment.text) {
        usableAttachments++;
        textFileParts.push(
          `\n--- FILE: ${name} ---\n${attachment.text.slice(0, 200000)}\n--- END FILE: ${name} ---\n`
        );
      }
    }

    if (textFileParts.length) {
      const fileText =
        "The following text/code files are attached:\n" +
        textFileParts.join("\n");
      geminiParts.push({ text: fileText });
      openRouterParts.push({ type: "text", text: fileText });
    }

    if (usableAttachments === 0 && !message) {
      return jsonError(
        400,
        "No readable attachment data was received. Please reattach the file and try again."
      );
    }

    const systemPrompt =
      "You are the AI assistant inside a Study/Tickets web app. " +
      "Answer clearly, accurately and helpfully. Use the user's language. " +
      "When an image is attached, inspect it before answering. " +
      "When a PDF is attached, read and analyze it before answering. " +
      "Do not pretend to see or read information that is not present.";

    let geminiFailure = "";

    // 1) Try Google Gemini first.
    if (geminiKey) {
      try {
        const geminiResponse = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": geminiKey
            },
            body: JSON.stringify({
              systemInstruction: {
                parts: [{ text: systemPrompt }]
              },
              contents: [
                {
                  role: "user",
                  parts: geminiParts.length
                    ? geminiParts
                    : [{ text: "Please carefully analyze the attached file(s)." }]
                }
              ],
              generationConfig: {
                maxOutputTokens: 4096
              }
            })
          }
        );

        const raw = await geminiResponse.text();
        let data = {};
        try {
          data = raw ? JSON.parse(raw) : {};
        } catch {
          data = {};
        }

        if (geminiResponse.ok) {
          const output = (data?.candidates?.[0]?.content?.parts || [])
            .map(part => part?.text || "")
            .filter(Boolean)
            .join("\n")
            .trim();

          if (output) {
            return res.status(200).json({
              output,
              model: geminiModel,
              provider: "google"
            });
          }

          geminiFailure = "Gemini returned an empty response.";
        } else {
          geminiFailure = `Gemini error (${geminiResponse.status}): ${getErrorMessage(data, raw)}`;
        }
      } catch (error) {
        geminiFailure = `Gemini connection error: ${error?.message || "Network error"}`;
      }
    } else {
      geminiFailure = "GEMINI_API_KEY is missing in the deployment environment.";
    }

    // 2) If Gemini is unavailable, use OpenRouter as the backup.
    if (!openRouterKey) {
      return jsonError(
        502,
        "Gemini failed and OpenRouter backup is not configured.",
        geminiFailure
      );
    }

    const openRouterMessages = [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: openRouterParts.length
          ? openRouterParts
          : message || "Please carefully analyze the attached file(s)."
      }
    ];

    const openRouterRequest = {
      model: openRouterModel,
      messages: openRouterMessages,
      max_tokens: 4096,
      provider: {
        allow_fallbacks: true
      }
    };

    const openRouterHeaders = {
      Authorization: `Bearer ${openRouterKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer":
        process.env.SITE_URL || "https://complete-task-ai.vercel.app",
      "X-Title": process.env.SITE_NAME || "COMPLETE//TASK"
    };

    const maxAttempts = 3;
    let lastStatus = 502;
    let lastDetails = "";

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const upstream = await fetch(
          `${openRouterBaseUrl}/chat/completions`,
          {
            method: "POST",
            headers: openRouterHeaders,
            body: JSON.stringify(openRouterRequest)
          }
        );

        const raw = await upstream.text();
        let data = {};
        try {
          data = raw ? JSON.parse(raw) : {};
        } catch {
          data = {};
        }

        if (upstream.ok) {
          const content = data?.choices?.[0]?.message?.content;
          const output = Array.isArray(content)
            ? content.map(part => part?.text || "").filter(Boolean).join("\n")
            : String(content || data?.output_text || "").trim();

          if (output) {
            return res.status(200).json({
              output,
              model: data?.model || openRouterModel,
              provider: "openrouter",
              fallback: true
            });
          }

          lastStatus = 502;
          lastDetails = "OpenRouter returned an empty response.";
        } else {
          lastStatus = upstream.status;
          lastDetails = getErrorMessage(data, raw);
        }

        const retryable = [408, 429, 500, 502, 503, 504, 529].includes(lastStatus);
        if (!retryable || attempt === maxAttempts) break;

        const retryAfter = Number(upstream.headers.get("retry-after"));
        const delay =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 8000)
            : Math.min(attempt * 1200, 4000);

        await new Promise(resolve => setTimeout(resolve, delay));
      } catch (error) {
        lastStatus = 502;
        lastDetails = error?.message || "Network error while contacting OpenRouter.";
        if (attempt === maxAttempts) break;
        await new Promise(resolve => setTimeout(resolve, attempt * 1200));
      }
    }

    return jsonError(
      lastStatus,
      "Both Gemini and OpenRouter failed.",
      `Gemini: ${geminiFailure}\nOpenRouter: ${lastDetails}`
    );
  } catch (error) {
    console.error("AI chat handler error:", error);
    return res.status(500).json({
      error: error?.message || "Server error while contacting AI providers."
    });
  }
}
