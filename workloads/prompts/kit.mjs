// Small helpers for the prompt lists. s() is a short prompt. l() is a long prompt: the question first, then the documents.
export const s = (category, shape, prompt, maxTokens, constraints = {}) => ({category, shape, prompt, sources: [], maxTokens, constraints});
export const l = (category, shape, question, sources, maxTokens, constraints = {}) => ({category, shape, prompt: question, sources, maxTokens, constraints});
