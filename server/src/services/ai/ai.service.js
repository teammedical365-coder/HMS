const geminiProvider = require('./providers/gemini.provider');
const aiWalletService = require('./aiWallet.service');
const { validateMedia, classifyContent } = require('./mediaValidator');
const { buildAnalysisPrompt, buildTextSummaryPrompt, buildComparisonPrompt } = require('./promptBuilder');

class AIService {
    get _provider() {
        return geminiProvider;
    }

    /**
     * Process wallet deduction for a successful AI action.
     * Uses centralized AIWalletService.
     */
    async _processBilling(operation, rawUsage, userContext = {}, metadata = {}) {
        const hospitalId = userContext.hospitalId;
        const defaultModel = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
        const usage = rawUsage || { promptTokens: 0, candidateTokens: 0, totalTokens: 0, modelName: defaultModel };

        if (!hospitalId) {
            console.warn(`[AI Wallet Billing Warning] No hospitalId provided for operation: ${operation}`);
            return {
                ...usage,
                actualApiCost: 0,
                estimatedCostInr: 0,
                estimatedCostUsd: 0,
                currency: 'INR'
            };
        }

        const billingResult = await aiWalletService.deductUsage({
            hospitalId,
            userId: userContext.userId,
            userRole: userContext.userRole || 'doctor',
            userName: userContext.userName || 'Doctor/Staff',
            patientId: userContext.patientId,
            operation,
            action: userContext.action || '',
            model: usage.modelName || defaultModel,
            rawUsage: usage,
            metadata
        });

        return {
            ...usage,
            tokensUsed: billingResult.tokensUsed || usage.totalTokens || 0,
            actualApiCost: billingResult.actualCostInr || 0,
            estimatedCostInr: billingResult.actualCostInr || 0,
            estimatedCostUsd: billingResult.costUsd || 0,
            currency: 'TOKENS',
            wallet: billingResult.wallet || null,
            warningLevel: billingResult.warningLevel || null,
            warningMessage: billingResult.warningMessage || null
        };
    }

    /**
     * Record a failed AI request — no wallet charge.
     */
    async _recordFailure(operation, userContext = {}, errorMessage = '', metadata = {}) {
        if (!userContext.hospitalId) return;
        try {
            await aiWalletService.recordFailure({
                hospitalId: userContext.hospitalId,
                userId: userContext.userId,
                userRole: userContext.userRole || 'doctor',
                userName: userContext.userName || 'Doctor/Staff',
                patientId: userContext.patientId,
                operation,
                model: process.env.GEMINI_MODEL || 'gemini-2.0-flash',
                error: errorMessage,
                metadata
            });
        } catch (err) {
            console.error('[AI Service] recordFailure error:', err.message);
        }
    }

    /**
     * Strip markdown code fences and parse JSON safely, including recovery of truncated JSON objects.
     */
    _stripCodeFences(text) {
        return String(text || '')
            .replace(/^\uFEFF/, '')
            .replace(/```(?:json)?\s*/gi, '')
            .replace(/```/g, '')
            .trim();
    }

    _looksLikeJsonPayload(text) {
        const s = String(text || '').trim();
        return s.startsWith('{') || s.startsWith('[');
    }

    /**
     * Safely attempt to close a truncated JSON string cut off by MAX_TOKENS,
     * preserving complete fields and trimming an incomplete trailing word inside an open string.
     */
    _tryRecoverTruncatedJson(text) {
        const s = String(text || '').trim();
        if (!s.startsWith('{')) return null;

        const stack = [];
        let inString = false;
        let escaped = false;
        let lastSafeStringPos = -1;

        for (let i = 0; i < s.length; i++) {
            const ch = s[i];
            if (escaped) {
                escaped = false;
                continue;
            }
            if (ch === '\\' && inString) {
                escaped = true;
                continue;
            }
            if (ch === '"') {
                inString = !inString;
                if (inString) lastSafeStringPos = i;
                continue;
            }
            if (!inString) {
                if (ch === '{' || ch === '[') stack.push(ch);
                else if (ch === '}' || ch === ']') {
                    if (stack.length > 0) stack.pop();
                }
            }
        }

        // Strip trailing incomplete escape, close open string (trimming mid-token word fragment if needed), remove dangling comma/colon
        let repaired = s.replace(/\\+$/, '');
        if (inString) {
            // Trim incomplete trailing word if cut inside a sentence after the opening quote
            const openQuoteIdx = lastSafeStringPos;
            const afterQuote = repaired.slice(openQuoteIdx + 1);
            if (afterQuote.length > 20 && /\w$/.test(afterQuote)) {
                const lastSpace = afterQuote.lastIndexOf(' ');
                if (lastSpace > 10) {
                    repaired = repaired.slice(0, openQuoteIdx + 1 + lastSpace).replace(/[,;:\-\(\s]+$/, '') + '...';
                }
            }
            repaired += '"';
        }

        // Remove dangling key without value (e.g. `, "ImportantFindings":` or `, "key"`) and trailing commas
        repaired = repaired
            .replace(/,\s*"[^"]*"\s*:\s*$/s, '')
            .replace(/,\s*"[^"]*"\s*$/s, '')
            .replace(/,\s*$/s, '');

        // Recompute unclosed delimiters on cleaned string and close in reverse order
        const closeStack = [];
        let strFlag = false;
        let escFlag = false;
        for (let i = 0; i < repaired.length; i++) {
            const ch = repaired[i];
            if (escFlag) { escFlag = false; continue; }
            if (ch === '\\' && strFlag) { escFlag = true; continue; }
            if (ch === '"') { strFlag = !strFlag; continue; }
            if (!strFlag) {
                if (ch === '{' || ch === '[') closeStack.push(ch);
                else if (ch === '}' || ch === ']') closeStack.pop();
            }
        }
        while (closeStack.length > 0) {
            const opener = closeStack.pop();
            repaired += opener === '{' ? '}' : ']';
        }

        try {
            const parsed = JSON.parse(repaired);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        } catch {
            return null;
        }
    }

    /**
     * Parse Gemini response text as JSON, with graceful fallback and truncation recovery.
     */
    _parseJsonResponse(text) {
        const cleanedText = this._stripCodeFences(text);

        try {
            const parsed = JSON.parse(cleanedText);
            return { parsed, raw: null, recovered: false };
        } catch {
            // Try to extract balanced JSON object from mixed content
            const startIdx = cleanedText.indexOf('{');
            const endIdx = cleanedText.lastIndexOf('}');
            if (startIdx !== -1 && endIdx > startIdx) {
                try {
                    const parsed = JSON.parse(cleanedText.slice(startIdx, endIdx + 1));
                    return { parsed, raw: null, recovered: false };
                } catch {
                    // Fall through to truncated recovery
                }
            }

            if (startIdx !== -1) {
                const recoveredObj = this._tryRecoverTruncatedJson(cleanedText.slice(startIdx));
                if (recoveredObj) {
                    return { parsed: recoveredObj, raw: null, recovered: true };
                }
            }

            return { parsed: null, raw: cleanedText, recovered: false };
        }
    }

    _sanitizeSuggestions(rawSuggestions) {
        if (!Array.isArray(rawSuggestions)) return [];
        return rawSuggestions
            .filter(item => item && typeof item === 'object')
            .map(item => ({
                finding: String(item.finding || item.Finding || item.name || item.Name || item.parameter || item.Parameter || '').trim(),
                suggestedStep: String(item.suggestedStep || item.SuggestedStep || item.SuggestedNextStep || item.suggested_step || item.suggestion || item.Suggestion || item.nextStep || item.NextStep || '').trim(),
                why: String(item.why || item.Why || item.reason || item.Reason || item.basedOn || item.BasedOn || '').trim()
            }))
            .filter(item => item.finding || item.suggestedStep)
            .slice(0, 5);
    }

    _pickCaseInsensitiveField(obj, candidateKeys) {
        if (!obj || typeof obj !== 'object') return undefined;
        const lowerMap = new Map(Object.keys(obj).map(k => [k.toLowerCase(), obj[k]]));
        for (const key of candidateKeys) {
            if (obj[key] !== undefined && obj[key] !== null) return obj[key];
            const found = lowerMap.get(key.toLowerCase());
            if (found !== undefined && found !== null) return found;
        }
        return undefined;
    }

    _normalizeSummaryObject(parsed) {
        if (!parsed || typeof parsed !== 'object') return parsed;
        const overall = this._pickCaseInsensitiveField(parsed, ['OverallSummary', 'overallSummary', 'summary', 'clinicalSummary']);
        const reportType = this._pickCaseInsensitiveField(parsed, ['ReportType', 'reportType', 'DocumentType', 'documentType']);
        const contentType = this._pickCaseInsensitiveField(parsed, ['ContentType', 'contentType']);
        const importantFindings = this._pickCaseInsensitiveField(parsed, ['ImportantFindings', 'importantFindings', 'KeyFindings', 'keyFindings', 'findings']);
        const abnormalValues = this._pickCaseInsensitiveField(parsed, ['AbnormalValues', 'abnormalValues', 'AbnormalParameters', 'abnormalParameters', 'abnormalResults']);
        const visibleObservations = this._pickCaseInsensitiveField(parsed, ['VisibleObservations', 'visibleObservations', 'observations']);
        const notableFindings = this._pickCaseInsensitiveField(parsed, ['NotableFindings', 'notableFindings']);
        const rawSuggestions = this._pickCaseInsensitiveField(parsed, ['ReportBasedSuggestions', 'reportBasedSuggestions', 'suggestions', 'ReportSuggestions', 'clinicalSuggestions']);

        const normalized = { ...parsed };
        if (contentType !== undefined) normalized.ContentType = contentType;
        if (reportType !== undefined) normalized.ReportType = reportType;
        if (overall !== undefined) normalized.OverallSummary = overall;
        if (Array.isArray(importantFindings)) normalized.ImportantFindings = importantFindings;
        if (Array.isArray(abnormalValues)) normalized.AbnormalValues = abnormalValues;
        if (Array.isArray(visibleObservations)) normalized.VisibleObservations = visibleObservations;
        if (Array.isArray(notableFindings)) normalized.NotableFindings = notableFindings;
        normalized.ReportBasedSuggestions = this._sanitizeSuggestions(rawSuggestions || []);
        return normalized;
    }

    /**
     * Extract text from a report image/PDF using OCR.
     */
    async extractReportText(base64Image, mimeType, userContext = {}) {
        const prompt = "Extract all text from this medical report. Return ONLY the raw text word for word. Do not summarize or format. If the image is not a document or contains no text, return an empty string.";
        try {
            const { text, usage } = await this._provider.analyzeImage(prompt, base64Image, mimeType);
            await this._processBilling('OCR_EXTRACTION', { ...usage, fallbackCharCount: (text || '').length }, userContext, { mimeType });
            return text;
        } catch (err) {
            await this._recordFailure('OCR_EXTRACTION', userContext, err.message, { mimeType });
            throw err;
        }
    }

    /**
     * Compact raw clinical/PDF text before sending to Gemini:
     * strips boilerplate blank lines, page markers, repeated header/footer lines,
     * and enforces a hard character ceiling to stay well inside the 3k-4k summary token budget.
     */
    compressClinicalText(rawText, maxChars = 7500) {
        if (!rawText) return '';
        let str = typeof rawText === 'string' ? rawText : JSON.stringify(rawText, (k, v) => {
            if (v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) return undefined;
            if (k === '_id' || k === '__v' || k === 'hospitalId' || k === 'createdAt' || k === 'updatedAt') return undefined;
            return v;
        });

        const lines = str
            .replace(/\r\n/g, '\n')
            .replace(/<<<PAGE:(\d+)>>>/g, '[P$1]')
            .split('\n')
            .map(l => l.replace(/[ \t]{2,}/g, ' ').trim())
            .filter(Boolean);

        // Count repeated boilerplate lines (e.g. hospital headers/footers repeated on every PDF page)
        const freq = new Map();
        for (const line of lines) {
            if (line.length <= 120) freq.set(line, (freq.get(line) || 0) + 1);
        }

        const kept = [];
        const seenBoilerplate = new Set();
        let prevLine = '';
        for (const line of lines) {
            if (line === prevLine) continue;
            if (/^[-_=*•.]{3,}$/.test(line)) continue;
            if (freq.get(line) >= 3) {
                if (seenBoilerplate.has(line)) continue;
                seenBoilerplate.add(line);
            }
            kept.push(line);
            prevLine = line;
        }

        const compact = kept.join('\n').trim();
        if (compact.length <= maxChars) return compact;
        return compact.slice(0, maxChars - 16).trimEnd() + '\n[...truncated]';
    }

    /**
     * Keep only recent conversation turns and cap message length to minimize chat tokens.
     */
    _trimChatMessages(messages, maxTurns = 6) {
        if (!Array.isArray(messages)) return [];
        const normalized = messages
            .map(m => ({
                role: (m?.role === 'assistant' || m?.role === 'model' || m?.role === 'ai') ? 'assistant' : 'user',
                content: typeof m === 'string' ? m.trim() : String(m?.content || m?.text || '').trim()
            }))
            .filter(m => m.content.length > 0);

        const recent = normalized.slice(-Math.max(1, maxTurns));
        return recent.map((m, idx) => {
            const isLatest = idx === recent.length - 1;
            let text = m.content;
            // Strip repeated historical "[Clinical Context: ...]" blocks on older turns
            if (!isLatest) {
                text = text.replace(/^\[Clinical Context:[\s\S]*?\]\s*/i, '').trim() || text;
                if (text.length > 900) text = text.slice(0, 885).trimEnd() + '... [trimmed]';
            } else if (text.length > 3500) {
                text = text.slice(0, 3480).trimEnd() + '... [trimmed]';
            }
            return { role: m.role, content: text };
        });
    }

    /**
     * Generate a smart report summary — content-type-aware.
     * Uses compact text generation when selectable PDF text is available (cuts token cost ~70-80%),
     * falling back to multimodal media analysis for scans/images.
     */
    async generateReportSummary(base64Image, mimeType, userContext = {}, fileName = '', extractedText = '') {
        const contentClass = classifyContent(mimeType, fileName);
        const meaningfulExtracted = String(extractedText || '').replace(/<<<PAGE:\d+>>>/g, '').trim();
        const useTextFastPath = meaningfulExtracted.length >= 100 && mimeType === 'application/pdf';

        const compressedText = useTextFastPath ? this.compressClinicalText(extractedText, 9500) : '';
        const prompt = useTextFastPath
            ? buildTextSummaryPrompt(compressedText, fileName, contentClass)
            : buildAnalysisPrompt(contentClass, mimeType);

        console.log(`\x1b[36m[AI Analysis]\x1b[0m Content: \x1b[33m${contentClass}\x1b[0m | Mode: ${useTextFastPath ? 'text-compact' : 'multimodal'} | MIME: ${mimeType} | File: ${fileName || '(unnamed)'}`);

        try {
            const summaryGenConfig = {
                maxOutputTokens: 2400,
                temperature: 0.2,
                responseMimeType: 'application/json',
                thinkingConfig: { thinkingBudget: 0 }
            };
            const { text, usage, finishReason } = useTextFastPath
                ? await this._provider.generateText(prompt, undefined, summaryGenConfig)
                : await this._provider.analyzeImage(prompt, base64Image, mimeType, undefined, summaryGenConfig);

            const isMaxTokens = finishReason === 'MAX_TOKENS';
            if (isMaxTokens) {
                console.warn(`[AI Summary] Model hit MAX_TOKENS (model=${usage?.modelName || 'unknown'}, file=${fileName || 'report'}). Applying safe JSON recovery.`);
            }

            const billingUsage = await this._processBilling('REPORT_SUMMARY', { ...usage, fallbackCharCount: (text || '').length }, userContext, {
                mimeType,
                contentClass,
                fileName,
                mode: useTextFastPath ? 'text' : 'multimodal',
                finishReason: finishReason || 'UNKNOWN'
            });

            const { parsed, raw, recovered } = this._parseJsonResponse(text);

            if (parsed && typeof parsed === 'object') {
                const normalized = this._normalizeSummaryObject(parsed);

                // Ensure nested OverallSummary never contains unparsed JSON text
                if (typeof normalized.OverallSummary === 'string' && this._looksLikeJsonPayload(normalized.OverallSummary)) {
                    const nested = this._parseJsonResponse(normalized.OverallSummary);
                    if (nested.parsed && typeof nested.parsed === 'object') {
                        const innerNorm = this._normalizeSummaryObject(nested.parsed);
                        Object.assign(normalized, innerNorm);
                    } else {
                        normalized.OverallSummary = 'Clinical report analyzed. Review structured findings and abnormal parameters below.';
                    }
                }

                const reportBasedSuggestions = Array.isArray(normalized.ReportBasedSuggestions) ? normalized.ReportBasedSuggestions : [];

                return {
                    summary: normalized,
                    reportBasedSuggestions,
                    usage: billingUsage,
                    truncated: Boolean(isMaxTokens || recovered),
                    finishReason: finishReason || null
                };
            }

            // Never leak raw truncated JSON starting with '{' or '[' into OverallSummary
            const safeRawSummary = (raw && !this._looksLikeJsonPayload(raw))
                ? raw
                : 'Summary generation was incomplete due to truncated structured output. Please click Generate Summary again.';

            const fallbackSummary = {
                ContentType: 'General Analysis',
                ReportType: 'Unknown',
                OverallSummary: safeRawSummary,
                ImportantFindings: [],
                AbnormalValues: [],
                VisibleObservations: [],
                NotableFindings: [],
                ReportBasedSuggestions: []
            };

            return {
                summary: fallbackSummary,
                reportBasedSuggestions: [],
                usage: billingUsage,
                truncated: true,
                finishReason: finishReason || null
            };
        } catch (err) {
            await this._recordFailure('REPORT_SUMMARY', userContext, err.message, { mimeType, contentClass, fileName });
            throw err;
        }
    }

    /**
     * General media analysis — handles any supported file type with optional question.
     */
    async analyzeMedia(base64Data, mimeType, userContext = {}, userQuestion = '', fileName = '') {
        const contentClass = classifyContent(mimeType, fileName);
        const prompt = buildAnalysisPrompt(contentClass, mimeType, userQuestion);

        const operation = userQuestion ? 'MEDIA_QA' : 'MEDIA_ANALYSIS';
        console.log(`\x1b[36m[AI Media Analysis]\x1b[0m Class: \x1b[33m${contentClass}\x1b[0m | MIME: ${mimeType} | Question: ${userQuestion ? 'Yes' : 'No'}`);

        try {
            const mediaGenConfig = {
                maxOutputTokens: 1800,
                temperature: 0.2,
                responseMimeType: 'application/json'
            };
            const { text, usage, finishReason } = await this._provider.analyzeImage(prompt, base64Data, mimeType, undefined, mediaGenConfig);
            if (finishReason === 'MAX_TOKENS') {
                console.warn(`[AI Media Analysis] Model hit MAX_TOKENS (file=${fileName || 'media'}).`);
            }
            const billingUsage = await this._processBilling(operation, { ...usage, fallbackCharCount: (text || '').length }, userContext, { mimeType, contentClass, fileName, hasQuestion: !!userQuestion });

            const { parsed, raw } = this._parseJsonResponse(text);

            if (parsed) {
                return { analysis: parsed, usage: billingUsage };
            }

            const safeMediaSummary = (raw && !this._looksLikeJsonPayload(raw))
                ? raw
                : 'Media analysis output was truncated. Please retry.';

            return {
                analysis: {
                    ContentType: 'General Analysis',
                    OverallSummary: safeMediaSummary,
                    VisibleObservations: [],
                    NotableFindings: []
                },
                usage: billingUsage
            };
        } catch (err) {
            await this._recordFailure(operation, userContext, err.message, { mimeType, contentClass, fileName });
            throw err;
        }
    }

    /**
     * Compare two reports/images — content-aware comparison.
     */
    async compareReports(latestBase64, latestMime, prevBase64, prevMime, userContext = {}) {
        const contentClass = classifyContent(latestMime, '');
        const prompt = buildComparisonPrompt(contentClass);
        
        try {
            const compareGenConfig = {
                maxOutputTokens: 1800,
                temperature: 0.2,
                responseMimeType: 'application/json'
            };
            const { text, usage, finishReason } = await this._provider.compareImages(prompt, latestBase64, latestMime, prevBase64, prevMime, undefined, compareGenConfig);
            if (finishReason === 'MAX_TOKENS') {
                console.warn('[AI Report Comparison] Model hit MAX_TOKENS during comparison.');
            }
            const billingUsage = await this._processBilling('REPORT_COMPARISON', { ...usage, fallbackCharCount: (text || '').length }, userContext, { latestMime, prevMime, contentClass });
            
            const { parsed, raw } = this._parseJsonResponse(text);

            if (parsed) {
                return { comparison: parsed, usage: billingUsage };
            }

            const safeChange = (raw && !this._looksLikeJsonPayload(raw))
                ? raw
                : 'Comparison output was truncated. Please retry.';

            return {
                comparison: {
                    NewFindings: [],
                    RemovedFindings: [],
                    ChangedFindings: [],
                    OverallChange: safeChange
                },
                usage: billingUsage
            };
        } catch (err) {
            await this._recordFailure('REPORT_COMPARISON', userContext, err.message, { latestMime, prevMime, contentClass });
            throw err;
        }
    }

    /**
     * Text-only chat with AI assistant.
     */
    async chatWithAssistant(messages, userContext = {}) {
        const trimmedMessages = this._trimChatMessages(messages, 6);
        const systemPrompt = `You are Medical365 AI Assistant, a knowledgeable clinical decision-support partner for doctors.
Provide clear, well-structured, genuinely helpful responses in clean Markdown (use ## headings, organized bullet points, and concise comparison tables for numeric lab parameters when appropriate).
- Explain abnormal findings, clinical patterns, and reference ranges thoroughly based strictly on the provided patient/report records (never fabricate lab values).
- When asked about clinical management, differential workup, or treatment ("ilaj / management"), outline 2 to 4 clear, evidence-based clinical management considerations or further investigations for the treating physician to evaluate.
- Keep language direct, medically accurate, and scannable without unnecessary filler.
- End management/treatment responses with: "Final clinical decisions and diagnosis should be confirmed by the treating physician."`;

        try {
            const { text, usage } = await this._provider.chatCompletion(systemPrompt, trimmedMessages, undefined, {
                maxOutputTokens: 1800,
                temperature: 0.3,
                thinkingConfig: { thinkingBudget: 0 }
            });
            const billingUsage = await this._processBilling('CLINICAL_CHAT', { ...usage, fallbackCharCount: (text || '').length }, userContext, { messageCount: trimmedMessages.length });
            return { reply: text, usage: billingUsage };
        } catch (err) {
            await this._recordFailure('CLINICAL_CHAT', userContext, err.message, { messageCount: trimmedMessages.length });
            throw err;
        }
    }

    /**
     * Chat with AI assistant + media attachments.
     */
    async chatWithMedia(messages, mediaInputs, userContext = {}) {
        const trimmedMessages = this._trimChatMessages(messages, 6);
        const systemPrompt = `You are Medical365 AI Assistant, a clinical decision-support partner for doctors.
Provide clear, thorough, well-structured Markdown answers (headings, bullet points, and parameter tables where helpful) strictly grounded in the visible report/image content (never fabricate unseen values).
When asked about clinical management or further workup, present 2 to 4 structured evidence-based considerations for physician review, noting that final clinical decisions remain with the treating doctor.`;

        try {
            const { text, usage } = await this._provider.chatWithMedia(systemPrompt, trimmedMessages, mediaInputs, undefined, {
                maxOutputTokens: 1800,
                temperature: 0.3,
                thinkingConfig: { thinkingBudget: 0 }
            });
            const billingUsage = await this._processBilling('CLINICAL_CHAT_MEDIA', { ...usage, fallbackCharCount: (text || '').length }, userContext, {
                messageCount: trimmedMessages.length,
                mediaCount: mediaInputs ? mediaInputs.length : 0
            });
            return { reply: text, usage: billingUsage };
        } catch (err) {
            await this._recordFailure('CLINICAL_CHAT_MEDIA', userContext, err.message, {
                messageCount: trimmedMessages.length,
                mediaCount: mediaInputs ? mediaInputs.length : 0
            });
            throw err;
        }
    }
}

module.exports = new AIService();
