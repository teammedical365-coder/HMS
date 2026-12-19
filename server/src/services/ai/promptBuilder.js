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

const REPORT_BASED_SUGGESTIONS_RULES = `Rules for ReportBasedSuggestions: max 3 short items from abnormal/high/low/positive findings only (combine related abnormalities, omit normal values, [] if all normal). Each item: {"finding":"...","suggestedStep":"Cautious clinical discussion step","why":"Exact abnormal value & ref range"}. Never prescribe meds/diagnose/hallucinate. Be concise: do NOT repeat findings across OverallSummary, ImportantFindings, and AbnormalValues. Return ONLY valid compact JSON.`;

function buildTextSummaryPrompt(reportText, fileName = '', contentClass = 'text-report') {
    const label = fileName ? ` (${fileName})` : '';
    const isDoc = contentClass === 'document';
    return `Medical AI assistant. Summarize this clinical ${isDoc ? 'document' : 'report'}${label} concisely without repeating items across sections. Return ONLY compact JSON:
{"ContentType":"${isDoc ? 'Document' : 'Text Report'}","ReportType":"Identified type","OverallSummary":"2-4 crisp lines covering main takeaway only. No diagnosis/prescription.","ImportantFindings":["Max 5 short key findings"],"AbnormalValues":["Param: Value (Ref Range)"],"ReportBasedSuggestions":[{"finding":"","suggestedStep":"Doctor consultation/evaluation discussion","why":"Value vs ref range"}]}
${REPORT_BASED_SUGGESTIONS_RULES}

REPORT TEXT:
${reportText}`;
}

function buildTextReportPrompt() {
    return `Medical AI assistant. Summarize this report concisely without repeating findings across sections. Return ONLY compact JSON:
{"ContentType":"Text Report","ReportType":"Identified type","OverallSummary":"2-4 crisp lines. No diagnosis/treatment advice.","ImportantFindings":["Max 5 short findings"],"AbnormalValues":["Param: Value (Ref)"],"ReportBasedSuggestions":[{"finding":"","suggestedStep":"","why":""}]}
${REPORT_BASED_SUGGESTIONS_RULES}`;
}

function buildMedicalImagePrompt() {
    return `Medical AI imaging assistant. Describe only visible facts concisely using cautious terms ("appears to show","consistent with"). No diagnosis/prescriptions. Return ONLY compact JSON:
{"ContentType":"Medical Image","ImageType":"X-Ray/MRI/CT/USG/ECG/Unknown","BodyRegion":"Region or Not Identifiable","ImageQuality":"Adequate/Limited/Insufficient","OverallSummary":"2-4 crisp factual lines.","VisibleObservations":["Max 5 concise observations"],"NotableFindings":["Significant findings only"],"ReportBasedSuggestions":[{"finding":"","suggestedStep":"","why":""}],"Disclaimer":"AI-assisted summary; confirm with qualified clinician."}
${REPORT_BASED_SUGGESTIONS_RULES}`;
}

function buildChartTablePrompt() {
    return `Medical AI assistant. Summarize this chart/table concisely from visible values only. Return ONLY compact JSON:
{"ContentType":"Chart/Table","ChartType":"Type","OverallSummary":"2-4 crisp lines on main trend/data.","VisibleObservations":["Max 4 key trends/points"],"NotableFindings":["Max 3 insights"],"ExtractedData":["Key metrics only"],"ReportBasedSuggestions":[{"finding":"","suggestedStep":"","why":""}]}
${REPORT_BASED_SUGGESTIONS_RULES}`;
}

function buildDocumentPrompt(mimeType) {
    if (mimeType === 'application/pdf') {
        return `Medical AI assistant. Summarize this document concisely without repeating items across sections. Return ONLY compact JSON:
{"ContentType":"Document","ReportType":"Identified type","OverallSummary":"2-4 crisp lines on key findings. No diagnosis/treatment.","ImportantFindings":["Max 5 short findings"],"AbnormalValues":["Param: Value (Ref)"],"VisibleObservations":["Visual chart/image note only if any"],"ReportBasedSuggestions":[{"finding":"","suggestedStep":"","why":""}]}
${REPORT_BASED_SUGGESTIONS_RULES}`;
    }
    return buildGeneralAnalysisPrompt();
}

function buildPhotoAnalysisPrompt() {
    return `Medical AI assistant. Analyze this image concisely from visible content only (no fabrication/diagnosis). Return ONLY compact JSON:
{"ContentType":"Image Analysis","ImageType":"Report Photo/Clinical Photo/Scan/Other","OverallSummary":"2-4 crisp lines.","VisibleObservations":["Max 4 observations"],"NotableFindings":["Max 4 significant findings"],"ExtractedText":"Key visible text summary or empty string","ReportBasedSuggestions":[{"finding":"","suggestedStep":"","why":""}]}
${REPORT_BASED_SUGGESTIONS_RULES}`;
}

function buildGeneralAnalysisPrompt() {
    return `Medical AI assistant. Summarize visible content concisely without diagnosis. Return ONLY compact JSON:
{"ContentType":"General Analysis","OverallSummary":"2-4 crisp lines.","VisibleObservations":["Max 4 observations"],"NotableFindings":["Max 3 findings"],"ExtractedText":"Key text or empty string","ReportBasedSuggestions":[]}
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
