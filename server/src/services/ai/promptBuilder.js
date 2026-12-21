/**
 * Prompt Builder — Content-type-aware prompt construction
 * for the Medical365 AI multimodal analysis system.
 * 
 * Generates the appropriate Gemini prompt based on the detected content type,
 * ensuring medical safety, factual accuracy, and proper output formatting.
 */

const MEDICAL_DISCLAIMER = `
IMPORTANT: This is an AI-assisted observation summary and NOT a definitive medical diagnosis.
All findings should be reviewed and confirmed by a qualified medical professional.
Do not use this summary as a substitute for professional medical evaluation.`;

/**
 * Build the summary/analysis prompt based on content classification.
 * @param {string} contentClass - 'text-report' | 'medical-image' | 'document' | 'chart-table' | 'photo' | 'unknown'
 * @param {string} mimeType - The resolved MIME type
 * @param {string} [userQuestion] - Optional user question about the content
 * @returns {string} The prompt string
 */
function buildAnalysisPrompt(contentClass, mimeType, userQuestion) {
    // If user asked a specific question, wrap it with context-aware instructions
    if (userQuestion && userQuestion.trim()) {
        return buildQuestionPrompt(contentClass, userQuestion.trim());
    }

    switch (contentClass) {
        case 'medical-image':
            return buildMedicalImagePrompt();
        case 'chart-table':
            return buildChartTablePrompt();
        case 'text-report':
            return buildTextReportPrompt();
        case 'document':
            return buildDocumentPrompt(mimeType);
        case 'photo':
            return buildPhotoAnalysisPrompt();
        default:
            return buildGeneralAnalysisPrompt();
    }
}

const REPORT_BASED_SUGGESTIONS_RULES = `Rules for ReportBasedSuggestions:
- Whenever the report contains ANY abnormal, elevated, low, borderline, or positive findings (e.g. elevated SGOT/SGPT/ALP, high HbA1c/glucose, low hemoglobin, abnormal lipids/thyroid/renal markers), ALWAYS generate 2 to 5 actionable, strictly report-grounded clinical suggestions for the treating doctor. Combine closely related abnormalities sensibly (e.g. liver transaminases together) without leaving this array empty when abnormalities exist.
- Return [] ONLY if every evaluated parameter/impression in the report is completely normal.
- Format each item strictly as: {"finding":"Abnormal finding name","suggestedStep":"Cautious clinical review or workup step for the treating doctor","why":"Exact abnormal value(s), units, and reference range from this report"}.
- Never invent values, prescribe definitive medications/dosages, or fabricate findings.
- Ensure complete valid JSON with NO markdown fences and NO truncated strings.`;

function _getSummaryDetailGuidance(reportTextLength = 0) {
    if (reportTextLength >= 3000) {
        return 'This is a multi-panel/detailed clinical report. Provide a thorough, cohesive clinical summary (5-8 well-formed sentences) covering key normal panels evaluated, all significant abnormal findings, pattern/clinical context, and monitoring priorities.';
    }
    if (reportTextLength >= 1200) {
        return 'Provide a clear, complete clinical summary (4-6 sentences) covering evaluated panels, pertinent normal results, abnormal values, and overall clinical picture.';
    }
    return 'Provide a complete, clear clinical summary covering key results and abnormalities proportionally to the report content.';
}

function buildTextSummaryPrompt(reportText, fileName = '', contentClass = 'text-report') {
    const label = fileName ? ` (${fileName})` : '';
    const isDoc = contentClass === 'document';
    const detailGuidance = _getSummaryDetailGuidance(String(reportText || '').length);
    return `You are a clinical AI assistant summarizing a medical ${isDoc ? 'document' : 'report'}${label} for a physician.
${detailGuidance}

Return ONLY a valid JSON object matching this exact schema:
{
  "ContentType": "${isDoc ? 'Document' : 'Text Report'}",
  "ReportType": "Identified report/panel type (e.g. Complete Blood Count, LFT, Comprehensive Metabolic Panel, Lipid Profile, HbA1c)",
  "OverallSummary": "Complete, clearly written clinical summary paragraph covering abnormal values and key evaluated normal panels. No cutoff mid-sentence.",
  "ImportantFindings": ["All clinically relevant findings across abnormal and key normal panels"],
  "AbnormalValues": [
    {
      "parameter": "Exact parameter name (e.g. SGOT / AST)",
      "value": "Measured numeric/text result",
      "unit": "Unit (e.g. U/L, %, mg/dL) or empty string",
      "referenceRange": "Reference interval shown on report",
      "status": "High | Low | Positive | Abnormal"
    }
  ],
  "ReportBasedSuggestions": [
    {
      "finding": "Specific abnormal finding",
      "suggestedStep": "Focused clinical correlation, repeat testing, or specialist evaluation step",
      "why": "Observed result vs reference range in this report"
    }
  ]
}
- Populate EVERY abnormal marker present in the report inside AbnormalValues ([] only if all markers are normal).
- Do NOT truncate or artificially omit clinically significant findings or abnormal panels.
${REPORT_BASED_SUGGESTIONS_RULES}

REPORT TEXT:
${reportText}`;
}

function buildTextReportPrompt() {
    return `You are a clinical AI assistant analyzing a medical report for a physician. Read all pages/sections carefully and return ONLY a valid JSON object:
{
  "ContentType": "Text Report",
  "ReportType": "Identified report type",
  "OverallSummary": "Complete, clearly written clinical summary paragraph covering abnormal results, key evaluated normal panels, and overall clinical picture.",
  "ImportantFindings": ["All clinically relevant findings across evaluated panels"],
  "AbnormalValues": [
    {"parameter": "Parameter", "value": "Result", "unit": "Unit", "referenceRange": "Ref Range", "status": "High | Low | Abnormal"}
  ],
  "ReportBasedSuggestions": [
    {"finding": "", "suggestedStep": "", "why": ""}
  ]
}
Populate ALL abnormal parameters present in the report into AbnormalValues.
${REPORT_BASED_SUGGESTIONS_RULES}`;
}

function buildMedicalImagePrompt() {
    return `You are a medical AI imaging assistant. Describe only visible observations using cautious language ("appears to show", "consistent with") without definitive diagnosis or prescriptions. Return ONLY a valid JSON object:
{
  "ContentType": "Medical Image",
  "ImageType": "X-Ray/MRI/CT/USG/ECG/Unknown",
  "BodyRegion": "Region or Not Identifiable",
  "ImageQuality": "Adequate/Limited/Insufficient",
  "OverallSummary": "Clear, complete factual summary of visible imaging findings and quality.",
  "VisibleObservations": ["Detailed anatomical and technical observations"],
  "NotableFindings": ["Significant clinical observations"],
  "ReportBasedSuggestions": [{"finding": "", "suggestedStep": "", "why": ""}],
  "Disclaimer": "AI-assisted summary; confirm with qualified clinician."
}
${REPORT_BASED_SUGGESTIONS_RULES}`;
}

function buildChartTablePrompt() {
    return `You are a medical AI assistant. Summarize all visible values, axes, and trends from this chart/table concisely and completely. Return ONLY a valid JSON object:
{
  "ContentType": "Chart/Table",
  "ChartType": "Type",
  "OverallSummary": "Complete clinical summary of trends and metrics shown.",
  "VisibleObservations": ["Key trends and data points"],
  "NotableFindings": ["Clinically significant insights"],
  "ExtractedData": ["Important tabular/chart values"],
  "ReportBasedSuggestions": [{"finding": "", "suggestedStep": "", "why": ""}]
}
${REPORT_BASED_SUGGESTIONS_RULES}`;
}

function buildDocumentPrompt(mimeType) {
    if (mimeType === 'application/pdf') {
        return `You are a clinical AI assistant analyzing a medical document for a physician. Examine all text, tables, charts, and panels thoroughly and return ONLY a valid JSON object:
{
  "ContentType": "Document",
  "ReportType": "Identified document/report type",
  "OverallSummary": "Complete, clearly written clinical summary covering abnormal findings, key evaluated normal panels, and clinical significance.",
  "ImportantFindings": ["All clinically relevant findings from text and tables"],
  "AbnormalValues": [
    {"parameter": "Parameter", "value": "Result", "unit": "Unit", "referenceRange": "Ref Range", "status": "High | Low | Abnormal"}
  ],
  "VisibleObservations": ["Visual chart/image note only if present"],
  "ReportBasedSuggestions": [{"finding": "", "suggestedStep": "", "why": ""}]
}
Populate ALL abnormal markers visible in the document inside AbnormalValues.
${REPORT_BASED_SUGGESTIONS_RULES}`;
    }
    return buildGeneralAnalysisPrompt();
}

function buildPhotoAnalysisPrompt() {
    return `You are a clinical AI assistant analyzing an uploaded medical report photo or clinical image. Transcribe and evaluate visible parameters carefully without fabricating unseen details. Return ONLY a valid JSON object:
{
  "ContentType": "Image Analysis",
  "ImageType": "Report Photo/Clinical Photo/Scan/Other",
  "OverallSummary": "Complete factual summary of visible findings and report parameters.",
  "ImportantFindings": ["Key findings read from visible text/image"],
  "AbnormalValues": [
    {"parameter": "Parameter", "value": "Result", "unit": "Unit", "referenceRange": "Ref Range", "status": "High | Low | Abnormal"}
  ],
  "VisibleObservations": ["Additional visible observations"],
  "NotableFindings": ["Significant abnormalities or visual findings"],
  "ExtractedText": "Key visible report text summary or empty string",
  "ReportBasedSuggestions": [{"finding": "", "suggestedStep": "", "why": ""}]
}
${REPORT_BASED_SUGGESTIONS_RULES}`;
}

function buildGeneralAnalysisPrompt() {
    return `You are a medical AI assistant. Summarize the visible content clearly and factually without definitive diagnosis. Return ONLY a valid JSON object:
{
  "ContentType": "General Analysis",
  "OverallSummary": "Complete factual summary of visible content.",
  "VisibleObservations": ["Key observations"],
  "NotableFindings": ["Clinically significant findings if any"],
  "ExtractedText": "Key text or empty string",
  "ReportBasedSuggestions": [{"finding": "", "suggestedStep": "", "why": ""}]
}
${REPORT_BASED_SUGGESTIONS_RULES}`;
}

function buildQuestionPrompt(contentClass, question) {
    const note = contentClass === 'medical-image'
        ? 'Use cautious observational phrasing; no definitive diagnosis.'
        : 'Answer strictly from visible content; no treatment prescriptions.';

    return `Medical AI assistant. Answer the doctor's question concisely: "${question.replace(/"/g, '\\"')}"
${note} Return ONLY compact JSON:
{"ContentType":"Q&A Response","Question":"${question.replace(/"/g, '\\"')}","Answer":"Concise factual answer from visible content.","VisibleObservations":["Max 3 supporting facts"],"Confidence":"High/Medium/Low","Disclaimer":"Confirm findings with qualified medical review."}`;
}

/**
 * Build a comparison prompt for two media inputs
 */
function buildComparisonPrompt(contentClass) {
    if (contentClass === 'medical-image') {
        return `You are a medical AI assistant. Compare the two provided medical images.
Keep it strictly factual based on visual observations. Do NOT generate any diagnosis, treatment suggestions, prescriptions, or medical advice.
Return ONLY a valid JSON string with the following structure (no markdown, no other text):
{
  "ContentType": "Medical Image Comparison",
  "NewFindings": ["New observation in the latest image"],
  "RemovedFindings": ["Observation no longer visible"],
  "ChangedFindings": ["Change description: previous → current"],
  "OverallChange": "Short factual statement summarizing visual differences.",
  "Disclaimer": "AI-assisted comparison. All findings should be confirmed by a qualified medical professional."
}
If a section has no findings, return an empty array. Do not invent details.
Use cautious language for all observations.`;
    }

    // Default comparison prompt (existing behavior preserved)
    return `You are a medical AI assistant. Compare the latest medical report with the previous medical report.
Keep it strictly factual based on the data. Do NOT generate any diagnosis, treatment suggestions, prescriptions, or medical advice.
Return ONLY a valid JSON string with the following structure (no markdown, no other text):
{
  "NewFindings": ["Finding 1", "Finding 2"],
  "RemovedFindings": ["Finding 1", "Finding 2"],
  "ChangedFindings": ["Parameter 1: Old Value -> New Value"],
  "OverallChange": "Short factual statement summarizing the difference."
}
If a section is empty, return an empty array. Do not invent details.`;
}

module.exports = {
    buildAnalysisPrompt,
    buildTextSummaryPrompt,
    buildComparisonPrompt,
    buildTextReportPrompt,
    buildMedicalImagePrompt,
    buildChartTablePrompt,
    buildDocumentPrompt,
    buildPhotoAnalysisPrompt,
    buildGeneralAnalysisPrompt,
    buildQuestionPrompt,
    MEDICAL_DISCLAIMER
};
