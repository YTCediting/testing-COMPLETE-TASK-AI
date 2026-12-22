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
    "Unknown Gemini error";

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
    if (!geminiKey) {
      return jsonError(500, "GEMINI_API_KEY is missing in the deployment environment.");
    }

    const selectedModel = String(
      (String(body.model || "").startsWith("gemini-")
        ? body.model
        : process.env.GEMINI_MODEL || "gemini-3.8-flash")
    ).trim();

    // Gemini-only resilience: if the selected Gemini model is overloaded,
    // retry it and then try another supported Gemini model.
    const modelCandidates = [...new Set([
      selectedModel,
      selectedModel === "gemini-3.5-flash-lite"
        ? "gemini-3.8-flash"
        : "gemini-3.5-flash-lite"
    ])];

    const geminiParts = [];
    const textFileParts = [];

    if (message) geminiParts.push({ text: message });

    let usableAttachments = 0;

    for (const attachment of attachments) {
      if (!attachment) continue;

      const name = String(attachment.name || "file");
      const type = String(attachment.type || "").toLowerCase();
      const data = attachment.data;

      if (type.startsWith("image/") && typeof data === "string" && data) {
        const parsed = extractDataUrl(data, type);
        if (parsed) {
          usableAttachments++;
          geminiParts.push({
            inlineData: {
              mimeType: parsed.mimeType,
              data: parsed.data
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
      geminiParts.push({
        text:
          "The following text/code files are attached:\n" +
          textFileParts.join("\n")
      });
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

    const retryableStatuses = [408, 429, 500, 502, 503, 504, 529];
    let lastStatus = 502;
    let lastDetails = "";

    for (const model of modelCandidates) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const upstream = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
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
                contents: [{
                  role: "user",
                  parts: geminiParts.length
                    ? geminiParts
                    : [{ text: "Please carefully analyze the attached file(s)." }]
                }],
                generationConfig: {
                  maxOutputTokens: 4096
                }
              })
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
            const output = (data?.candidates?.[0]?.content?.parts || [])
              .map(part => part?.text || "")
              .filter(Boolean)
              .join("\n")
              .trim();

            if (output) {
              return res.status(200).json({
                output,
                model: data?.modelVersion || model,
                provider: "google"
              });
            }

            lastStatus = 502;
            lastDetails = "Gemini returned an empty response.";
          } else {
            lastStatus = upstream.status;
            lastDetails = getErrorMessage(data, raw);
          }

          if (!retryableStatuses.includes(lastStatus)) {
            return jsonError(
              lastStatus,
              `Gemini request failed (${lastStatus}).`,
              lastDetails
            );
          }

          if (attempt < 2) {
            const retryAfter = Number(upstream.headers.get("retry-after"));
            const delay = Number.isFinite(retryAfter) && retryAfter > 0
              ? Math.min(retryAfter * 1000, 5000)
              : 1200;
            await new Promise(resolve => setTimeout(resolve, delay));
          }
        } catch (error) {
          lastStatus = 502;
          lastDetails = error?.message || "Network error while contacting Gemini.";
          if (attempt < 2) {
            await new Promise(resolve => setTimeout(resolve, 1200));
          }
        }
      }
    }

    return jsonError(
      lastStatus,
      "Gemini is temporarily unavailable. Please try again in a moment.",
      lastDetails
    );
  } catch (error) {
    console.error("Gemini chat handler error:", error);
    return res.status(500).json({
      error: error?.message || "Server error while contacting Gemini."
    });
  }
}
