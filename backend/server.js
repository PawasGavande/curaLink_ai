require("dotenv").config();
const express = require("express");
const axios = require("axios");
const cors = require("cors");

const app = express();

app.use(cors({ origin: process.env.CORS_ORIGIN || "http://localhost:3000" }));
app.use(express.json());

// =========================
// 🔹 CONTEXT MEMORY
// =========================
let lastContext = {};

// =========================
// 🔹 SCORING FUNCTION
// =========================
function scoreResult(item, query) {
  let score = 0;

  const text = item.title.toLowerCase();
  const q = query.toLowerCase();

  if (text.includes(q)) score += 10;

  q.split(" ").forEach((word) => {
    if (text.includes(word)) score += 2;
  });

  if (item.year && item.year !== "N/A") {
    const year = parseInt(item.year);
    if (year >= 2022) score += 10;
    else if (year >= 2019) score += 6;
    else score += 2;
  }

  if (item.source === "PubMed") score += 12;
  if (item.source === "ClinicalTrials") score += 11;
  if (item.source === "OpenAlex") score += 6;

  return score;
}

// =========================
// 🔹 BASIC DISEASE KNOWLEDGE
// =========================
function getBasicDiseaseInfo(disease) {
  const d = disease.toLowerCase();

  if (d.includes("blood cancer")) {
    return `
### Types of Blood Cancer

1. Leukemia
- Affects white blood cells
- Can be acute or chronic

2. Lymphoma
- Affects lymphatic system
- Includes Hodgkin and Non-Hodgkin lymphoma

3. Multiple Myeloma
- Affects plasma cells
- Weakens bones and immune system
`;
  }

  if (d.includes("lung cancer")) {
    return `
### Types of Lung Cancer

1. Non-Small Cell Lung Cancer (NSCLC)
- Most common type
- Slower growing

2. Small Cell Lung Cancer (SCLC)
- Fast growing and aggressive
`;
  }

  if (d.includes("diabetes")) {
    return `
### Types of Diabetes

1. Type 1 Diabetes
- Autoimmune condition
- Requires insulin therapy

2. Type 2 Diabetes
- Most common
- Linked to lifestyle and insulin resistance
`;
  }

  return "";
}

// =========================
// 🔹 PUBMED
// =========================
async function fetchPubMed(query) {
  try {
    const res = await axios.get(
      `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${encodeURIComponent(
        query
      )}&retmax=10&retmode=json`
    );

    const ids = res.data.esearchresult.idlist;

    return ids.map((id) => ({
      title: `Research study related to ${query} (PubMed ID: ${id})`,
      year: "N/A",
      source: "PubMed",
      url: `https://pubmed.ncbi.nlm.nih.gov/${id}/`,
    }));
  } catch {
    return [];
  }
}

// =========================
// 🔹 CLINICAL TRIALS
// =========================
async function fetchClinicalTrials(disease) {
  try {
    const res = await axios.get(
      `https://clinicaltrials.gov/api/v2/studies?query.cond=${encodeURIComponent(
        disease
      )}&pageSize=10&format=json`
    );

    const studies = res.data.studies || [];

    return studies.map((study) => ({
      title:
        study.protocolSection?.identificationModule?.briefTitle ||
        `Clinical trial for ${disease}`,
      year: "N/A",
      source: "ClinicalTrials",
      url: `https://clinicaltrials.gov/study/${
        study.protocolSection?.identificationModule?.nctId
      }`,
    }));
  } catch {
    return [];
  }
}

// =========================
// OPENALEX
// =========================
async function fetchOpenAlex(query) {
  try {
    const res = await axios.get(
      `https://api.openalex.org/works?search=${encodeURIComponent(
        query
      )}&per-page=50`
    );

    return (res.data.results || []).map((p) => ({
      title: p.display_name || "No title",
      year: p.publication_year || "N/A",
      source: "OpenAlex",
      url: p.id || "",
    }));
  } catch {
    console.log("OpenAlex failed, continuing with other sources");
    return [];
  }
}

// =========================
// 🔹 LLM + SMART FALLBACK
// =========================
async function generateLLMResponse(data, disease, query) {
  try {
    const compactData = data.map((item) => item.title);

    const prompt = `
You are a medical AI assistant.

Condition: ${disease}
Query: ${query}

Research Titles:
${JSON.stringify(compactData)}

Provide structured answer:
- Condition Overview
- Types / Explanation
- Research Insights
- Clinical Trials
- Conclusion
`;

    const response = await axios.post(
      `${process.env.OLLAMA_URL || "http://localhost:11434"}/api/generate`,
      {
        model: process.env.OLLAMA_MODEL || "phi3",
        prompt,
        stream: false,
      },
      { timeout: 60000 }
    );

    return response.data.response;
  } catch (error) {
    console.log("LLM failed → using smart fallback");

    const condition = disease || "the condition";
    const titles = data.map((item) => item.title).slice(0, 3);
    const basicInfo = getBasicDiseaseInfo(condition);

    return `
### Condition Overview
${condition} is a medical condition that requires proper diagnosis and treatment.

${basicInfo}

### Research Insights
Key findings from recent studies:
- ${titles[0] || "Emerging research trends"}
- ${titles[1] || "Advancements in treatment"}
- ${titles[2] || "Clinical improvements"}

### Clinical Trials
Ongoing clinical trials are exploring new therapies for ${condition}.

### Conclusion
Research is continuously improving understanding and treatment outcomes for ${condition}.

### Sources Used
Refer to the research papers listed below.
`;
  }
}

// =========================
// 🔹 MAIN API
// =========================
app.get("/health", (req, res) => res.json({ status: "ok" }));

app.post("/api/query", async (req, res) => {
  try {
    const { disease, query } = req.body;

    if (disease) {
      lastContext.disease = disease;
    }

    const finalDisease = disease || lastContext.disease;

    if (!finalDisease || !query) {
      return res.status(400).json({
        error: "Provide disease or query",
      });
    }

    const expandedQuery = `${query} ${finalDisease}`;

    const [openAlexPapers, pubmedRes, trialsRes] = await Promise.all([
      fetchOpenAlex(expandedQuery),
      fetchPubMed(expandedQuery),
      fetchClinicalTrials(finalDisease),
    ]);

    let filtered = openAlexPapers.filter((item) =>
      item.title.toLowerCase().includes(finalDisease.toLowerCase())
    );

    filtered = filtered.filter((item) => {
      if (!item.year || item.year === "N/A") return true;
      return parseInt(item.year) >= 2018;
    });

    let combined = [
      ...filtered,
      ...pubmedRes.slice(0, 3),
      ...trialsRes.slice(0, 3),
    ];

    combined = combined.map((item) => ({
      ...item,
      score: scoreResult(item, expandedQuery),
    }));

    combined.sort((a, b) => b.score - a.score);

    const topResults = combined.slice(0, 5);

    const aiResponse = await generateLLMResponse(
      topResults,
      finalDisease,
      query
    );

    res.json({
      success: true,
      diseaseUsed: finalDisease,
      structuredAnswer: aiResponse,
      sources: topResults,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: "Server error",
    });
  }
});

// =========================
// 🚀 START SERVER
// =========================
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
