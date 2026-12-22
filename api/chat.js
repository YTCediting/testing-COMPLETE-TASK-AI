export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const sendError = (status, error, details) =>
    res.status(status).json({
      error,
      ...(details ? { details: String(details).slice(0, 1800) } : {})
    });

  const parseData = (value, fallbackMime) => {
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

  try {
    const body = req.body || {};
    const message = String(body.message || "").trim();
    const attachments = Array.isArray(body.attachments)
      ? body.attachments.slice(0, 5)
      : [];

    // Accept the previous conversation turns sent by the frontend.
    // Gemini expects roles to be exactly "user" or "model".
    const history = Array.isArray(body.history)
      ? body.history.slice(-24).flatMap((item) => {
          if (!item || (item.role !== "user" && item.role !== "model")) return [];
          const text = typeof item.text === "string" ? item.text.trim().slice(0, 12000) : "";
          return text ? [{ role: item.role, parts: [{ text }] }] : [];
        })
      : [];

    if (!message && attachments.length === 0) {
      return sendError(400, "Message or attachment is required.");
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return sendError(500, "GEMINI_API_KEY is missing in Vercel Environment Variables.");
    }

    // Lock the application to the model the user confirmed is working.
    const model = "gemini-3.5-flash-lite";
    const parts = [];
    const textFiles = [];
    let usableAttachments = 0;

    if (message) parts.push({ text: message });

    for (const file of attachments) {
      if (!file) continue;
      const name = String(file.name || "file");
      const type = String(file.type || "").toLowerCase();
      const data = file.data;

      if (type.startsWith("image/") && typeof data === "string" && data) {
        const parsed = parseData(data, type);
        if (parsed) {
          usableAttachments++;
          parts.push({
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
        const parsed = parseData(data, "application/pdf");
        if (parsed) {
          usableAttachments++;
          parts.push({
            inlineData: {
              mimeType: "application/pdf",
              data: parsed.data
            }
          });
        }
        continue;
      }

      if (typeof file.text === "string" && file.text) {
        usableAttachments++;
        textFiles.push(
          `\n--- FILE: ${name} ---\n${file.text.slice(0, 150000)}\n--- END FILE: ${name} ---\n`
        );
      }
    }

    if (textFiles.length) {
      parts.push({
        text: "Attached text/code files:\n" + textFiles.join("\n")
      });
    }

    if (!message && usableAttachments === 0) {
      return sendError(400, "No readable attachment data was received. Please reattach the file.");
    }

    const systemPrompt =
      "You are the AI assistant inside a Study/Tickets web app. " +
      "Answer clearly, accurately and helpfully. Use the user's language. " +
      "Inspect attached images and read attached PDFs before answering. " +
      "Do not claim to see or read information that is not present.";

    const requestBody = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [
        ...history,
        {
          role: "user",
          parts: parts.length ? parts : [{ text: "Please analyze the attached file." }]
        }
      ],
      generationConfig: {
        maxOutputTokens: 2048,
        temperature: 0.7
      }
    };

    let lastStatus = 502;
    let lastMessage = "Unknown Gemini API error";

    // One bounded request: avoid long retry chains that make the chat feel frozen.
    for (let attempt = 1; attempt <= 1; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 20000);

      try {
        const response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": apiKey
            },
            body: JSON.stringify(requestBody),
            signal: controller.signal
          }
        );

        const raw = await response.text();
        let data = {};
        try {
          data = raw ? JSON.parse(raw) : {};
        } catch {
          data = {};
        }

        if (response.ok) {
          const output = (data?.candidates?.[0]?.content?.parts || [])
            .map(part => part?.text || "")
            .filter(Boolean)
            .join("\n")
            .trim();

          if (output) {
            return res.status(200).json({
              output,
              model,
              provider: "google"
            });
          }

          lastStatus = 502;
          lastMessage = "Gemini returned an empty response.";
        } else {
          lastStatus = response.status;
          lastMessage =
            data?.error?.message ||
            data?.error?.details ||
            raw ||
            "Gemini request failed.";
        }

        break;
      } catch (error) {
        lastStatus = error?.name === "AbortError" ? 504 : 502;
        lastMessage = error?.name === "AbortError"
          ? "Gemini request timed out after 20 seconds."
          : (error?.message || "Network error while contacting Gemini.");
        break;
      } finally {
        clearTimeout(timeout);
      }

    }

    return sendError(
      lastStatus,
      "Gemini Flash-Lite could not complete the request. Please try again.",
      lastMessage
    );
  } catch (error) {
    console.error("Gemini Flash-Lite handler error:", error);
    return res.status(500).json({
      error: error?.message || "Server error while contacting Gemini."
    });
  }
}
