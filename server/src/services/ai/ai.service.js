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
     * Parse Gemini response text as JSON, with graceful fallback.
     * Handles markdown code fences, partial JSON, and non-JSON responses.
     */
    _parseJsonResponse(text) {
        let cleanedText = text.replace(/```json/gi, '').replace(/```/g, '').trim();

        try {
            return { parsed: JSON.parse(cleanedText), raw: null };
        } catch (e) {
            // Try to extract JSON from mixed content
            const jsonMatch = cleanedText.match(/\{[\s\S]*\}/);
            if (jsonMatch) {
                try {
                    return { parsed: JSON.parse(jsonMatch[0]), raw: null };
                } catch (e2) {
                    // Fall through
                }
            }
            // Return raw text if JSON parsing fails entirely
            return { parsed: null, raw: cleanedText };
        }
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

        const compressedText = useTextFastPath ? this.compressClinicalText(extractedText, 7500) : '';
        const prompt = useTextFastPath
            ? buildTextSummaryPrompt(compressedText, fileName, contentClass)
            : buildAnalysisPrompt(contentClass, mimeType);

        console.log(`\x1b[36m[AI Analysis]\x1b[0m Content: \x1b[33m${contentClass}\x1b[0m | Mode: ${useTextFastPath ? 'text-compact' : 'multimodal'} | MIME: ${mimeType} | File: ${fileName || '(unnamed)'}`);

        try {
            const summaryGenConfig = { maxOutputTokens: 900, temperature: 0.2 };
            const { text, usage } = useTextFastPath
                ? await this._provider.generateText(prompt, undefined, summaryGenConfig)
                : await this._provider.analyzeImage(prompt, base64Image, mimeType, undefined, summaryGenConfig);
            const billingUsage = await this._processBilling('REPORT_SUMMARY', { ...usage, fallbackCharCount: (text || '').length }, userContext, { mimeType, contentClass, fileName, mode: useTextFastPath ? 'text' : 'multimodal' });
            
            const { parsed, raw } = this._parseJsonResponse(text);

            let reportBasedSuggestions = [];

            if (parsed) {
                const rawSuggestions = parsed.ReportBasedSuggestions || parsed.reportBasedSuggestions || parsed.suggestions || parsed.ReportSuggestions || [];
                if (Array.isArray(rawSuggestions)) {
                    reportBasedSuggestions = rawSuggestions
                        .filter(item => item && typeof item === 'object')
                        .map(item => ({
                            finding: (item.finding || item.Finding || item.name || item.parameter || '').trim(),
                            suggestedStep: (item.suggestedStep || item.SuggestedNextStep || item.suggested_step || item.suggestion || item.nextStep || '').trim(),
                            why: (item.why || item.Why || item.reason || item.Reason || item.basedOn || item.BasedOn || '').trim()
                        }))
                        .filter(item => item.finding || item.suggestedStep)
                        .slice(0, 3);
                }

                // Attach sanitized suggestions into summary object as well for backward compatibility
                parsed.ReportBasedSuggestions = reportBasedSuggestions;

                return { summary: parsed, reportBasedSuggestions, usage: billingUsage };
            }

            // Fallback: wrap raw text in a structured response
            const fallbackSummary = {
                ContentType: 'General Analysis',
                ReportType: 'Unknown',
                OverallSummary: raw || 'Unable to generate a structured summary for this content.',
                ImportantFindings: [],
                AbnormalValues: [],
                VisibleObservations: [],
                NotableFindings: [],
                ReportBasedSuggestions: []
            };

            return {
                summary: fallbackSummary,
                reportBasedSuggestions: [],
                usage: billingUsage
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
            const { text, usage } = await this._provider.analyzeImage(prompt, base64Data, mimeType);
            const billingUsage = await this._processBilling(operation, { ...usage, fallbackCharCount: (text || '').length }, userContext, { mimeType, contentClass, fileName, hasQuestion: !!userQuestion });

            const { parsed, raw } = this._parseJsonResponse(text);

            if (parsed) {
                return { analysis: parsed, usage: billingUsage };
            }

            return {
                analysis: {
                    ContentType: 'General Analysis',
                    OverallSummary: raw || 'Unable to analyze the provided content.',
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
            const { text, usage } = await this._provider.compareImages(prompt, latestBase64, latestMime, prevBase64, prevMime);
            const billingUsage = await this._processBilling('REPORT_COMPARISON', { ...usage, fallbackCharCount: (text || '').length }, userContext, { latestMime, prevMime, contentClass });
            
            const { parsed, raw } = this._parseJsonResponse(text);

            if (parsed) {
                return { comparison: parsed, usage: billingUsage };
            }

            return {
                comparison: {
                    NewFindings: [],
                    RemovedFindings: [],
                    ChangedFindings: [],
                    OverallChange: raw || 'Unable to compare the provided files.'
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
        const systemPrompt = `You are Medical365 AI Assistant for clinicians. Give concise, factual Markdown answers grounded strictly in provided records (never fabricate values). When asked about management/treatment ("ilaj / management"), list 2-3 brief evidence-based options for the clinician's review. End management replies with: "Clinical decisions should be confirmed by the treating doctor."`;

        try {
            const { text, usage } = await this._provider.chatCompletion(systemPrompt, trimmedMessages, undefined, { maxOutputTokens: 550, temperature: 0.3 });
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
        const systemPrompt = `You are Medical365 AI Assistant for clinicians. Give concise, factual Markdown answers strictly from visible report/image content (never fabricate). When asked about management, list 2-3 brief evidence-based clinical options for doctor review.`;

        try {
            const { text, usage } = await this._provider.chatWithMedia(systemPrompt, trimmedMessages, mediaInputs, undefined, { maxOutputTokens: 550, temperature: 0.3 });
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
