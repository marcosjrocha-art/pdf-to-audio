const express = require("express");
const path = require("path");
const fs = require("fs");
const multer = require("multer");
const { v4: uuidv4 } = require("uuid");
const gTTS = require("gtts");
const pdfjsLib = require("pdfjs-dist/legacy/build/pdf.js");

const app = express();
const PORT = process.env.PORT || 3000;

const PUBLIC_DIR = path.join(__dirname, "public");
const UPLOADS_DIR = path.join(__dirname, "uploads");
const AUDIO_DIR = path.join(__dirname, "audio");

for (const dir of [UPLOADS_DIR, AUDIO_DIR]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

app.use(express.static(PUBLIC_DIR));
app.use("/audio", express.static(AUDIO_DIR));

const jobs = new Map();
const sseClients = new Map();

function updateJob(jobId, patch) {
  const job = jobs.get(jobId);
  if (!job) return;
  const updated = { ...job, ...patch };
  jobs.set(jobId, updated);

  const clients = sseClients.get(jobId);
  if (clients) {
    const payload = JSON.stringify({
      jobId,
      status: updated.status,
      progress: updated.progress,
      message: updated.message,
      parts: updated.parts || [],
      error: updated.error || null,
    });
    for (const res of clients) {
      res.write(`event: progress\n`);
      res.write(`data: ${payload}\n\n`);
    }
  }
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^\w.-]+/g, "_");
    cb(null, `${Date.now()}_${safe}`);
  },
});

function fileFilter(req, file, cb) {
  if (file.mimetype === "application/pdf") return cb(null, true);
  return cb(new Error("Envie um arquivo PDF válido."), false);
}

const upload = multer({ storage, fileFilter });

function normalizeText(text) {
  return (text || "")
    .replace(/\s+/g, " ")
    .replace(/\u0000/g, "")
    .replace(/•/g, "-")
    .trim();
}

/**
 * Extrai texto página a página e agrupa em blocos (ex.: 10 páginas por parte)
 */
async function extractTextInParts(jobId, pdfPath, pagesPerPart = 10) {
  const data = new Uint8Array(fs.readFileSync(pdfPath));
  const loadingTask = pdfjsLib.getDocument({ data, disableWorker: true });
  const pdf = await loadingTask.promise;

  const totalPages = pdf.numPages;
  const parts = [];

  let currentText = "";
  let startPage = 1;
  let partIndex = 1;

  for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const content = await page.getTextContent();

    const pageText = content.items
      .filter((it) => it.str)
      .map((it) => it.str)
      .join(" ");

    currentText += pageText + "\n\n";

    // progresso de extração (0..40)
    const pct = Math.round((pageNum / totalPages) * 40);
    updateJob(jobId, {
      status: "processing",
      progress: Math.max(1, pct),
      message: `Extraindo texto: página ${pageNum}/${totalPages}...`,
    });

    // fecha a parte quando atingir pagesPerPart ou acabou o PDF
    const reachedLimit = (pageNum - startPage + 1) >= pagesPerPart;
    const isLastPage = pageNum === totalPages;

    if (reachedLimit || isLastPage) {
      parts.push({
        index: partIndex,
        startPage,
        endPage: pageNum,
        text: normalizeText(currentText),
      });

      partIndex++;
      startPage = pageNum + 1;
      currentText = "";
    }
  }

  return { totalPages, parts };
}

/**
 * Converte texto para mp3 (um mp3 por parte)
 */
async function textToMp3(text, lang, outputPath) {
  // chunks menores para gTTS não falhar
  const maxLen = 1200;
  const sentences = text.split(/(?<=[.!?])\s+/);
  const chunks = [];
  let cur = "";

  for (const s of sentences) {
    if ((cur + " " + s).length > maxLen) {
      if (cur.trim()) chunks.push(cur.trim());
      cur = s;
    } else {
      cur += (cur ? " " : "") + s;
    }
  }
  if (cur.trim()) chunks.push(cur.trim());

  // gera vários arquivos temporários e concatena “na unha”
  // (como agora cada parte é menor, fica bem mais estável)
  const tempFiles = [];
  for (let i = 0; i < chunks.length; i++) {
    const temp = outputPath.replace(/\.mp3$/i, `__tmp${String(i).padStart(4, "0")}.mp3`);
    tempFiles.push(temp);

    await new Promise((resolve, reject) => {
      const tts = new gTTS(chunks[i], lang);
      tts.save(temp, (err) => (err ? reject(err) : resolve()));
    });
  }

  await new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(outputPath);
    const appendNext = (idx) => {
      if (idx >= tempFiles.length) {
        ws.end();
        return resolve();
      }
      const rs = fs.createReadStream(tempFiles[idx]);
      rs.on("error", reject);
      rs.on("end", () => appendNext(idx + 1));
      rs.pipe(ws, { end: false });
    };
    ws.on("error", reject);
    appendNext(0);
  });

  for (const f of tempFiles) {
    try { fs.unlinkSync(f); } catch (_) {}
  }
}

app.post("/api/jobs", upload.single("pdf"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "Nenhum PDF enviado." });

    const jobId = uuidv4();
    const langChoice = (req.body.lang || "pt").toLowerCase();
    const lang = langChoice === "en" ? "en-us" : "pt-br";

    // páginas por parte (padrão 10)
    const pagesPerPart = Math.max(1, Math.min(30, Number(req.body.pagesPerPart) || 10));

    jobs.set(jobId, {
      id: jobId,
      status: "queued",
      progress: 0,
      message: "Job criado. Iniciando...",
      parts: [],
      lang,
      pagesPerPart,
      createdAt: Date.now(),
      error: null,
      text: "",
    });

    res.json({ jobId });

    (async () => {
      try {
        updateJob(jobId, { status: "processing", progress: 1, message: "Lendo PDF..." });

        const { totalPages, parts } = await extractTextInParts(jobId, req.file.path, pagesPerPart);
        if (!parts.length) throw new Error("Não consegui extrair texto do PDF.");

        // salva texto completo (para Web Speech / prévia)
        const fullText = parts.map(p => p.text).join("\n\n");
        updateJob(jobId, { text: fullText });

        // gera mp3 por parte
        const outParts = [];
        for (let i = 0; i < parts.length; i++) {
          const p = parts[i];

          const basePct = 40; // extração terminou
          const pct = basePct + Math.round(((i + 1) / parts.length) * 60); // 40..100

          updateJob(jobId, {
            status: "processing",
            progress: Math.min(99, pct),
            message: `Gerando MP3: parte ${i + 1}/${parts.length} (pág. ${p.startPage}-${p.endPage})...`,
          });

          const filename = `${jobId}_part_${String(p.index).padStart(3, "0")}.mp3`;
          const outputPath = path.join(AUDIO_DIR, filename);
          await textToMp3(p.text, lang, outputPath);

          outParts.push({
            index: p.index,
            startPage: p.startPage,
            endPage: p.endPage,
            audioUrl: `/audio/${filename}`,
          });
        }

        updateJob(jobId, {
          status: "done",
          progress: 100,
          message: `Concluído! ${outParts.length} parte(s) gerada(s).`,
          parts: outParts,
        });

        try { fs.unlinkSync(req.file.path); } catch (_) {}

      } catch (err) {
        console.error(err);
        updateJob(jobId, {
          status: "error",
          progress: 100,
          message: "Falha ao processar.",
          error: err.message || "Erro desconhecido",
        });
        try { fs.unlinkSync(req.file.path); } catch (_) {}
      }
    })();

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Erro ao criar job." });
  }
});

app.get("/api/jobs/:id/text", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job não encontrado." });
  if (!job.text) return res.status(400).json({ error: "Texto ainda não disponível." });
  res.json({ text: job.text, lang: job.lang });
});

app.get("/api/jobs/:id/stream", (req, res) => {
  const jobId = req.params.id;
  const job = jobs.get(jobId);
  if (!job) return res.status(404).end();

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");

  res.write(`event: progress\n`);
  res.write(`data: ${JSON.stringify({
    jobId,
    status: job.status,
    progress: job.progress,
    message: job.message,
    parts: job.parts || [],
    error: job.error || null,
  })}\n\n`);

  if (!sseClients.has(jobId)) sseClients.set(jobId, new Set());
  sseClients.get(jobId).add(res);

  req.on("close", () => {
    const set = sseClients.get(jobId);
    if (set) {
      set.delete(res);
      if (set.size === 0) sseClients.delete(jobId);
    }
  });
});

app.get("/", (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

app.listen(PORT, () => {
  console.log(`✅ Rodando em http://localhost:${PORT}`);
});
