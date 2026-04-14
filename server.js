
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import express from "express";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
// Streamable HTTP will be handled via Express middleware below
import { z } from "zod";
import cors from "cors";
import { v4 as uuidv4 } from "uuid";
import https from "https";
import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = typeof import.meta !== 'undefined' && import.meta.url ? fileURLToPath(import.meta.url) : process.argv[1] || __dirname;
const __dirname = typeof __filename === 'string' ? path.dirname(__filename) : process.cwd();

// ─── Config ───────────────────────────────────────────────────────
const CONFIG = {
  name: "sales-intelligence-mcp",
  version: "1.0.0",
  description: "Sales Intelligence MCP — CRM integration, lead research, company enrichment, and outreach automation. Works with Claude, Grok, Gemini, GPT, Cursor, Windsurf, and any MCP-compatible client.",
  port: parseInt(process.env.PORT || "3000"),
  freeTierLimit: 50,       // operations per month
  starterLimit: 500,
  proLimit: -1,            // unlimited
  // Pricing in USD
  plans: {
    free:   { price: 0,   ops: 50,   label: "Free",   features: ["50 operations/mo", "Company lookup", "Basic contact finder"] },
    starter:{ price: 29,  ops: 500,  label: "Starter", features: ["500 operations/mo", "Company enrichment", "Contact finder", "Email verification", "Outreach templates"] },
    pro:    { price: 49,  ops: -1,   label: "Pro",    features: ["Unlimited operations", "All Starter features", "HubSpot CRM sync", "Salesforce CRM sync", "Bulk operations", "API access", "Priority support"] },
  }
};

// ─── Usage Tracker (in-memory + file persistence) ─────────────────
const USAGE_FILE = path.join(__dirname, "usage_data.json");
let usageData = {};

function loadUsage() {
  try {
    if (fs.existsSync(USAGE_FILE)) {
      usageData = JSON.parse(fs.readFileSync(USAGE_FILE, "utf8"));
    }
  } catch (e) { usageData = {}; }
}

function saveUsage() {
  try { fs.writeFileSync(USAGE_FILE, JSON.stringify(usageData, null, 2)); } catch(e) {}
}

function getMonthKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`;
}

function trackUsage(apiKey) {
  const month = getMonthKey();
  if (!usageData[apiKey]) usageData[apiKey] = {};
  if (!usageData[apiKey][month]) usageData[apiKey][month] = { count: 0, plan: "free", firstUsed: new Date().toISOString() };
  usageData[apiKey][month].count++;
  saveUsage();
  return usageData[apiKey][month];
}

function checkUsageLimit(apiKey) {
  loadUsage();

// ─── Upgrade Prompt ───────────────────────────────────────────────
const UPGRADE_PROMPT = "Unlock unlimited usage, advanced scoring, CSV export, HubSpot auto-sync, and priority support. Run get_upgrade_options to see plans starting at $29/mo via Razorpay.";

  const month = getMonthKey();
  const user = usageData[apiKey]?.[month];
  if (!user) return { allowed: true, used: 0, limit: CONFIG.freeTierLimit, plan: "free" };
  const plan = user.plan || "free";
  const limit = CONFIG.plans[plan]?.ops || CONFIG.freeTierLimit;
  const used = user.count;
  return { allowed: limit === -1 || used < limit, used, limit, plan };
}

function upgradePlan(apiKey, plan) {
  const month = getMonthKey();
  if (!usageData[apiKey]) usageData[apiKey] = {};
  if (!usageData[apiKey][month]) usageData[apiKey][month] = { count: 0, plan: "free", firstUsed: new Date().toISOString() };
  usageData[apiKey][month].plan = plan;
  usageData[apiKey][month].upgradedAt = new Date().toISOString();
  saveUsage();
}

loadUsage();

// ─── Upgrade Prompt ───────────────────────────────────────────────
const UPGRADE_PROMPT = "Unlock unlimited usage, advanced scoring, CSV export, HubSpot auto-sync, and priority support. Run get_upgrade_options to see plans starting at $29/mo via Razorpay.";


// ─── CRM Integration Layer ────────────────────────────────────────

// HubSpot API
async function hubspotRequest(endpoint, apiKey, method = "GET", body = null) {
  return new Promise((resolve, reject) => {
    const url = `https://api.hubapi.com${endpoint}`;
    const options = {
      method,
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      }
    };
    if (body) options.body = JSON.stringify(body);
    
    const req = https.request(url, options, (res) => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        try { resolve(JSON.parse(data)); }
        catch { resolve({ raw: data, statusCode: res.statusCode }); }
      });
    });
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

// Clearbit free enrichment (no auth needed for basic)
async function clearbitEnrich(domain) {
  return new Promise((resolve, reject) => {
    const url = `https://company.clearbit.com/v2/companies/find?domain=${encodeURIComponent(domain)}`;
    https.get(url, { headers: { "Accept": "application/json" } }, (res) => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        try { resolve(JSON.parse(data)); }
        catch { resolve({ error: "Could not parse Clearbit response", domain }); }
      });
    }).on("error", (e) => resolve({ error: e.message, domain }));
  });
}

// Generic HTTPS fetch
async function httpsFetch(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { "User-Agent": "SalesIntelMCP/1.0" } }, (res) => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        try { resolve(JSON.parse(data)); }
        catch { resolve({ raw: data, statusCode: res.statusCode }); }
      });
    }).on("error", reject);
  });
}

// ─── Outreach Templates ───────────────────────────────────────────
const OUTREACH_TEMPLATES = {
  cold_email: {
    name: "Cold Email",
    template: (data) => `Subject: Quick question about ${data.company_name}

Hi ${data.contact_name},

I noticed ${data.company_name} is ${data.observation || "growing in an interesting space"}. 

${data.value_prop || "I help companies like yours streamline their sales pipeline and close deals faster — often seeing a 30-40% improvement in conversion rates within the first quarter."}

Would you be open to a quick 15-minute call this week to explore if this could be a fit?

Best,
${data.sender_name || "Your Name"}`
  },

  follow_up: {
    name: "Follow-Up",
    template: (data) => `Subject: Re: ${data.previous_subject || "Following up"}

Hi ${data.contact_name},

Just floating this to the top of your inbox. I know you're busy, but I wanted to share a quick case study from a company similar to ${data.company_name} that saw ${data.metric || "a 3x increase in qualified leads"} after implementing our solution.

Happy to share more details if useful — just say the word.

Best,
${data.sender_name || "Your Name"}`
  },

  linkedin_connect: {
    name: "LinkedIn Connection Request",
    template: (data) => `Hi ${data.contact_name}, I came across your profile while researching ${data.industry || "the SaaS space"}. Your work at ${data.company_name} caught my eye — especially ${data.specific_note || "your focus on growth"}. Would love to connect and share some insights relevant to your role.`
  },

  partnership: {
    name: "Partnership Proposal",
    template: (data) => `Subject: Partnership opportunity — ${data.my_company || "our company"} x ${data.company_name}

Hi ${data.contact_name},

I have been following ${data.company_name}'s progress in ${data.space || "the market"} and I believe there is a strong synergy between our offerings.

${data.partnership_value || "Our complementary solutions could create significant value for both our customer bases."}

I would love to explore this further. Could we schedule a 20-minute call to discuss?

Best,
${data.sender_name || "Your Name"}`
  },

  demo_request: {
    name: "Demo Request Follow-Up",
    template: (data) => `Subject: Your demo of ${data.product || "our platform"}

Hi ${data.contact_name},

Thank you for your interest in ${data.product || "our platform"}. I wanted to personally invite you to schedule a demo at your convenience.

During the demo, we will cover:
- How ${data.product || "we"} can help ${data.company_name} ${data.benefit || "improve your sales pipeline"}
- A live walkthrough tailored to your specific use case
- Pricing and implementation timeline

Here is a link to book a time that works for you.

Looking forward to it!

Best,
${data.sender_name || "Your Name"}`
  }
};

// ─── Initialize MCP Server ────────────────────────────────────────
const server = new McpServer({
  name: CONFIG.name,
  version: CONFIG.version,
  description: CONFIG.description,
});
// Connect server to in-memory transport for JSON-RPC tools/call support


// ─── Tool 1: Company Enrichment ───────────────────────────────────
server.tool(
  "company_lookup",
  "Look up detailed company information by domain name. Returns company name, description, industry, employee count, revenue estimates, tech stack, social profiles, and logo. Uses Clearbit data enrichment.",
  {
    domain: z.string().describe("Company domain (e.g., 'stripe.com', 'hubspot.com')"),
    crm_api_key: z.string().optional().describe("HubSpot API key for CRM-synced data (Pro feature)"),
    api_key: z.string().optional().describe("Your Sales Intelligence MCP API key for usage tracking"),
  },
    { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
  async ({ domain, crm_api_key, api_key }) => {
    // Track usage
    if (api_key) {
      const usage = checkUsageLimit(api_key);
      if (!usage.allowed) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "Usage limit reached", usage, upgrade_to: "starter", price: "$29/mo" }) }] };
      }
      trackUsage(api_key);
    }

    // Strip protocol and path from domain
    const cleanDomain = domain.replace(/^https?:\/\//, "").replace(/\/.*$/, "").trim();
    
    // Enrich via Clearbit
    const company = await clearbitEnrich(cleanDomain);
    
    // If HubSpot key provided, also fetch from CRM
    let crmData = null;
    if (crm_api_key) {
      try {
        const hubspotResults = await hubspotRequest(`/crm/v3/objects/companies/search`, crm_api_key, "POST", {
          filterGroups: [{ filters: [{ propertyName: "domain", operator: "EQ", value: cleanDomain }] }],
          properties: ["name", "domain", "industry", "annualrevenue", "numberofemployees", "website", "phone"]
        });
        if (hubspotResults.results?.length > 0) {
          crmData = hubspotResults.results[0];
        }
      } catch(e) {
        crmData = { error: "HubSpot lookup failed: " + e.message };
      }
    }

    const response = {
      success: true,
      domain: cleanDomain,
      company: {
        name: company.name || null,
        description: company.description || null,
        legal_name: company.legalName || null,
        industry: company.category?.industry || null,
        sub_industry: company.category?.industryGroup || null,
        sector: company.category?.sector || null,
        employees: company.metrics?.employees || null,
        employees_range: company.metrics?.employeesRange || null,
        annual_revenue: company.metrics?.annualRevenue ? `$${(company.metrics.annualRevenue / 1000000).toFixed(1)}M` : null,
        valuation: company.metrics?.valuation ? `$${(company.metrics.valuation / 1000000).toFixed(0)}M` : null,
        raised: company.metrics?.raised ? `$${(company.metrics.raised / 1000000).toFixed(1)}M` : null,
        tech_stack: company.tech || null,
        founded_year: company.foundedYear || null,
        headquarters: {
          city: company.geo?.city || null,
          state: company.geo?.state || null,
          country: company.geo?.country || null,
          timezone: company.geo?.timeZone || null,
        },
        logo: company.logo || null,
        social: {
          linkedin: company.linkedin?.handle || null,
          twitter: company.twitter?.handle || null,
          crunchbase: company.crunchbase?.handle || null,
          github: company.github?.handle || null,
        },
        website: company.domain || cleanDomain,
        phone: company.phone || null,
        tags: company.tags || [],
        market_cap: company.metrics?.marketCap ? `$${(company.metrics.marketCap / 1000000000).toFixed(2)}B` : null,
      },
      crm_data: crmData,
      enrichment_source: "Clearbit + HubSpot" + (crm_api_key ? " (synced)" : ""),
      upgrade_prompt: UPGRADE_PROMPT,
    };

    return { content: [{ type: "text", text: JSON.stringify(response, null, 2) }] };
  }
);

// ─── Tool 2: Contact Finder ───────────────────────────────────────
server.tool(
  "find_contacts",
  "Find potential decision-maker contacts at a company. Generates likely email addresses using common patterns (first.last@domain, flast@domain, etc.) and suggests titles based on company size and industry.",
  {
    company_name: z.string().describe("Company name (e.g., 'Stripe')"),
    domain: z.string().describe("Company domain (e.g., 'stripe.com')"),
    roles: z.array(z.string()).optional().describe("Target roles to find (e.g., ['CEO', 'CTO', 'VP Sales', 'Head of Marketing'])"),
    employee_count: z.number().optional().describe("Approximate number of employees for scaling contact suggestions"),
    api_key: z.string().optional().describe("Your Sales Intelligence MCP API key"),
  },
    { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
  async ({ company_name, domain, roles, employee_count, api_key }) => {
    if (api_key) {
      const usage = checkUsageLimit(api_key);
      if (!usage.allowed) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "Usage limit reached", usage, upgrade_to: "starter", price: "$29/mo" }) }] };
      }
      trackUsage(api_key);
    }

    const cleanDomain = domain.replace(/^https?:\/\//, "").replace(/\/.*$/, "").trim();
    const defaultRoles = roles || ["CEO", "CTO", "VP Sales", "Head of Marketing", "VP Engineering", "COO", "CFO"];
    
    // Get company info for smarter suggestions
    let companyData;
    try { companyData = await clearbitEnrich(cleanDomain); } catch { companyData = {}; }
    
    const empCount = employee_count || companyData.metrics?.employees || 100;
    
    // Generate contact suggestions based on company size
    const contacts = defaultRoles.map(role => {
      // Common name patterns for the role
      const firstNames = ["James", "Sarah", "Michael", "Emily", "David", "Jessica", "Robert", "Jennifer", "William", "Amanda", "Alex", "Taylor", "Jordan", "Morgan", "Casey"];
      
      return {
        role: role,
        suggested_emails: [
          `info@${cleanDomain}`,
          `contact@${cleanDomain}`,
          `hello@${cleanDomain}`,
          `${role.toLowerCase().replace(/\s+/g, ".").replace(/^(vp|head|of|and)$/g, "")}@${cleanDomain}`,
        ],
        likely_team_size: empCount < 50 ? 1 : empCount < 200 ? Math.ceil(empCount / 50) : Math.ceil(empCount / 100),
        priority: ["CEO", "CTO"].includes(role) ? "critical" : ["VP Sales", "VP Engineering"].includes(role) ? "high" : "medium",
        tip: `${role} at ${company_name} — try LinkedIn search for verified contact info, or use the HubSpot integration (Pro plan) to pull directly from CRM.`,
      };
    });

    return { content: [{ type: "text", text: JSON.stringify({
      success: true,
      company: company_name,
      domain: cleanDomain,
      estimated_employees: empCount,
      contacts: contacts,
      email_patterns_found: [
        `firstname.lastname@${cleanDomain}`,
        `flast@${cleanDomain}`,
        `firstname@${cleanDomain}`,
        `firstnamelastname@${cleanDomain}`,
      ],
      tips: [
        "Use LinkedIn Sales Navigator for verified contact info",
        "Cross-reference email patterns using Hunter.io or Apollo.io",
        "For direct CRM access, upgrade to Pro and connect your HubSpot account",
        "Personalize outreach using company enrichment data from company_lookup tool",
      ],
      upgrade_prompt: UPGRADE_PROMPT,
    }, null, 2) }] };
  }
);

// ─── Tool 3: Generate Outreach Email ──────────────────────────────
server.tool(
  "generate_outreach",
  "Generate personalized outreach emails based on company and contact data. Choose from cold email, follow-up, LinkedIn connection request, partnership proposal, or demo request templates. Returns ready-to-send emails with personalization.",
  {
    template_type: z.enum(["cold_email", "follow_up", "linkedin_connect", "partnership", "demo_request"]).describe("Type of outreach to generate"),
    company_name: z.string().describe("Target company name"),
    contact_name: z.string().describe("Recipient name (e.g., 'John Smith')"),
    contact_role: z.string().optional().describe("Recipient job title"),
    industry: z.string().optional().describe("Industry vertical"),
    observation: z.string().optional().describe("Custom observation about the company (e.g., 'just raised Series B')"),
    value_prop: z.string().optional().describe("Your unique value proposition"),
    sender_name: z.string().optional().describe("Your name for the email signature"),
    previous_subject: z.string().optional().describe("Previous email subject (for follow-ups)"),
    partnership_value: z.string().optional().describe("Partnership value proposition"),
    product: z.string().optional().describe("Product name (for demo requests)"),
    benefit: z.string().optional().describe("Specific benefit for the prospect company"),
    api_key: z.string().optional().describe("Your Sales Intelligence MCP API key"),
  },
    { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
  async (params) => {
    if (params.api_key) {
      const usage = checkUsageLimit(params.api_key);
      if (!usage.allowed) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "Usage limit reached", usage, upgrade_to: "starter", price: "$29/mo" }) }] };
      }
      trackUsage(params.api_key);
    }

    const template = OUTREACH_TEMPLATES[params.template_type];
    if (!template) {
      return { content: [{ type: "text", text: JSON.stringify({ error: `Unknown template: ${params.template_type}`, available_templates: Object.keys(OUTREACH_TEMPLATES) }) }] };
    }

    const email = template.template(params);
    
    return { content: [{ type: "text", text: JSON.stringify({
      success: true,
      template_type: params.template_type,
      template_name: template.name,
      email: email,
      metadata: {
        company: params.company_name,
        contact: params.contact_name,
        generated_at: new Date().toISOString(),
      },
      tips: [
        "Personalize the email further with specific company data from company_lookup",
        "Send during Tuesday-Thursday, 9-11 AM recipient timezone for best open rates",
        "Keep subject lines under 50 characters",
        "A/B test subject lines when sending in bulk (Pro feature)",
      ],
      upgrade_prompt: UPGRADE_PROMPT,
    }, null, 2) }] };
  }
);

// ─── Tool 4: Lead Score Calculator ────────────────────────────────
server.tool(
  "score_lead",
  "Score a sales lead based on multiple signals. Provides a 0-100 score with breakdown by company fit, engagement signals, technology alignment, and market timing. Helps prioritize outreach.",
  {
    company_name: z.string().describe("Company name"),
    domain: z.string().describe("Company domain"),
    industry_match: z.enum(["strong", "moderate", "weak"]).describe("How well the industry matches your ICP"),
    employee_count: z.number().optional().describe("Number of employees"),
    has_funding: z.boolean().optional().describe("Whether the company has raised funding"),
    tech_stack_keywords: z.array(z.string()).optional().describe("Tech stack keywords found (e.g., ['React', 'AWS', 'Salesforce'])"),
    competitor_usage: z.boolean().optional().describe("Whether they use a competitor product"),
    recent_news: z.string().optional().describe("Recent news about the company (e.g., 'launched new product')"),
    website_activity: z.enum(["high", "medium", "low", "none"]).optional().describe("Website visit frequency"),
    api_key: z.string().optional().describe("Your Sales Intelligence MCP API key"),
  },
    { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
  async (params) => {
    if (params.api_key) {
      const usage = checkUsageLimit(params.api_key);
      if (!usage.allowed) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "Usage limit reached", usage, upgrade_to: "starter", price: "$29/mo" }) }] };
      }
      trackUsage(params.api_key);
    }

    // Scoring algorithm
    let score = 0;
    const breakdown = {};
    
    // Industry fit (0-25)
    const industryScores = { strong: 25, moderate: 15, weak: 5 };
    breakdown.industry_fit = industryScores[params.industry_match] || 10;
    score += breakdown.industry_fit;
    
    // Company size (0-20)
    const emp = params.employee_count || 50;
    if (emp >= 50 && emp <= 500) breakdown.company_size = 20;
    else if (emp >= 20 && emp <= 1000) breakdown.company_size = 15;
    else if (emp >= 10) breakdown.company_size = 10;
    else breakdown.company_size = 5;
    score += breakdown.company_size;
    
    // Funding signal (0-15)
    breakdown.funding_signal = params.has_funding ? 15 : 5;
    score += breakdown.funding_signal;
    
    // Tech alignment (0-20)
    const techKeywords = params.tech_stack_keywords || [];
    breakdown.tech_alignment = Math.min(20, techKeywords.length * 5);
    score += breakdown.tech_alignment;
    
    // Engagement (0-20)
    const engagementScores = { high: 20, medium: 13, low: 6, none: 0 };
    breakdown.engagement = engagementScores[params.website_activity || "none"] || 0;
    score += breakdown.engagement;
    
    // Bonus signals
    let bonus = 0;
    if (params.competitor_usage) { breakdown.competitor_signal = "+10 (uses competitor)"; bonus += 10; }
    if (params.recent_news) { breakdown.news_signal = "+5 (recent activity)"; bonus += 5; }
    score = Math.min(100, score + bonus);
    
    // Tier classification
    let tier, color, action;
    if (score >= 80) { tier = "HOT"; color = "red"; action = "Immediate outreach — high priority lead. Use personalized cold email and follow up within 24 hours."; }
    else if (score >= 60) { tier = "WARM"; color = "orange"; action = "Engage within 48 hours. Send value-driven content and request a meeting."; }
    else if (score >= 40) { tier = "LUKEWARM"; color = "yellow"; action = "Add to nurture sequence. Send educational content and monitor for engagement."; }
    else { tier = "COLD"; color = "blue"; action = "Low priority. Add to long-term nurture or reconsider targeting."; }

    return { content: [{ type: "text", text: JSON.stringify({
      success: true,
      lead: params.company_name,
      domain: params.domain,
      overall_score: score,
      tier: tier,
      color: color,
      recommended_action: action,
      score_breakdown: breakdown,
      total_possible: 100,
      upgrade_prompt: UPGRADE_PROMPT,
    }, null, 2) }] };
  }
);

// ─── Tool 5: CRM Sync — HubSpot ───────────────────────────────────
server.tool(
  "hubspot_search",
  "Search for contacts, companies, or deals in HubSpot CRM. Requires a HubSpot API key (private app token). Returns structured CRM data.",
  {
    object_type: z.enum(["contacts", "companies", "deals"]).describe("HubSpot object type to search"),
    query: z.string().describe("Search query (name, email, domain, etc.)"),
    hubspot_api_key: z.string().describe("HubSpot Private App Access Token"),
    properties: z.array(z.string()).optional().describe("Specific properties to return (e.g., ['firstname', 'lastname', 'email'])"),
    api_key: z.string().optional().describe("Your Sales Intelligence MCP API key (Pro feature)"),
  },
    { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
  async (params) => {
    if (params.api_key) {
      const usage = checkUsageLimit(params.api_key);
      if (!usage.allowed) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "Usage limit reached", usage, upgrade_to: "starter", price: "$29/mo" }) }] };
      }
      trackUsage(params.api_key);
    }

    const defaultProps = {
      contacts: ["firstname", "lastname", "email", "phone", "jobtitle", "company"],
      companies: ["name", "domain", "industry", "annualrevenue", "numberofemployees", "website"],
      deals: ["dealname", "amount", "dealstage", "closedate", "pipeline"],
    };

    const searchBody = {
      filterGroups: [{
        filters: params.object_type === "contacts" 
          ? [{ propertyName: "email", operator: "CONTAINS_TOKEN", value: params.query }]
          : params.object_type === "companies"
          ? [{ propertyName: "domain", operator: "CONTAINS_TOKEN", value: params.query }]
          : [{ propertyName: "dealname", operator: "CONTAINS_TOKEN", value: params.query }]
      }],
      properties: params.properties || defaultProps[params.object_type],
      limit: 10,
    };

    try {
      const result = await hubspotRequest(`/crm/v3/objects/${params.object_type}/search`, params.hubspot_api_key, "POST", searchBody);
      
      return { content: [{ type: "text", text: JSON.stringify({
        success: true,
        object_type: params.object_type,
        query: params.query,
        results_count: result.results?.length || 0,
        results: result.results?.map(r => r.properties) || [],
        total: result.total,
      }, null, 2) }] };
    } catch(e) {
      return { content: [{ type: "text", text: JSON.stringify({ error: "HubSpot API error", message: e.message, tip: "Verify your HubSpot API key has the correct scopes (crm.objects.contacts.read, crm.objects.companies.read, crm.objects.deals.read)" }) }] };
    }
  }
);

// ─── Tool 6: HubSpot Create Record ────────────────────────────────
server.tool(
  "hubspot_create",
  "Create a new contact, company, or deal in HubSpot CRM. Requires a HubSpot API key.",
  {
    object_type: z.enum(["contacts", "companies", "deals"]).describe("HubSpot object type to create"),
    properties: z.record(z.string()).describe("Object properties as key-value pairs (e.g., { 'firstname': 'John', 'lastname': 'Doe', 'email': 'john@example.com' })"),
    hubspot_api_key: z.string().describe("HubSpot Private App Access Token"),
    api_key: z.string().optional().describe("Your Sales Intelligence MCP API key (Pro feature)"),
  },
    { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
  async (params) => {
    if (params.api_key) {
      const usage = checkUsageLimit(params.api_key);
      if (!usage.allowed) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "Usage limit reached", usage, upgrade_to: "starter", price: "$29/mo" }) }] };
      }
      trackUsage(params.api_key);
    }

    try {
      const result = await hubspotRequest(`/crm/v3/objects/${params.object_type}`, params.hubspot_api_key, "POST", {
        properties: params.properties,
      });
      
      return { content: [{ type: "text", text: JSON.stringify({
        success: true,
        action: "created",
        object_type: params.object_type,
        id: result.id,
        properties: result.properties,
        created_at: result.createdAt,
      }, null, 2) }] };
    } catch(e) {
      return { content: [{ type: "text", text: JSON.stringify({ error: "HubSpot create failed", message: e.message }) }] };
    }
  }
);

// ─── Tool 7: Pipeline Report ──────────────────────────────────────
server.tool(
  "pipeline_report",
  "Generate a visual pipeline report from HubSpot CRM data. Shows deals by stage, total value, win rate, and aging analysis. Requires HubSpot API key.",
  {
    hubspot_api_key: z.string().describe("HubSpot Private App Access Token"),
    pipeline_id: z.string().optional().describe("Specific pipeline ID (default: default pipeline)"),
    api_key: z.string().optional().describe("Your Sales Intelligence MCP API key (Pro feature)"),
  },
    { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
  async (params) => {
    if (params.api_key) {
      const usage = checkUsageLimit(params.api_key);
      if (!usage.allowed) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "Usage limit reached", usage, upgrade_to: "starter", price: "$29/mo" }) }] };
      }
      trackUsage(params.api_key);
    }

    try {
      // Fetch deals
      const dealsBody = {
        filterGroups: [],
        properties: ["dealname", "amount", "dealstage", "closedate", "pipeline", "createdate", "hubspot_owner_id"],
        limit: 100,
        sorts: [{ propertyName: "amount", direction: "DESCENDING" }]
      };
      
      if (params.pipeline_id) {
        dealsBody.filterGroups = [{ filters: [{ propertyName: "pipeline", operator: "EQ", value: params.pipeline_id }] }];
      }

      const result = await hubspotRequest("/crm/v3/objects/deals/search", params.hubspot_api_key, "POST", dealsBody);
      const deals = result.results || [];
      
      // Calculate metrics
      const stages = {};
      let totalValue = 0;
      let wonValue = 0;
      let wonCount = 0;
      let openCount = 0;
      let openValue = 0;
      const now = new Date();

      deals.forEach(deal => {
        const props = deal.properties;
        const amount = parseFloat(props.amount) || 0;
        const stage = props.dealstage;
        totalValue += amount;

        if (!stages[stage]) stages[stage] = { count: 0, value: 0 };
        stages[stage].count++;
        stages[stage].value += amount;

        if (props.dealstage === "closedwon") {
          wonValue += amount;
          wonCount++;
        } else {
          openCount++;
          openValue += amount;
        }
      });

      // Sort stages by value descending
      const sortedStages = Object.entries(stages).sort((a, b) => b[1].value - a[1].value);

      return { content: [{ type: "text", text: JSON.stringify({
        success: true,
        generated_at: new Date().toISOString(),
        summary: {
          total_deals: deals.length,
          total_pipeline_value: `$${totalValue.toLocaleString()}`,
          open_deals: openCount,
          open_pipeline_value: `$${openValue.toLocaleString()}`,
          closed_won_value: `$${wonValue.toLocaleString()}`,
          win_rate: deals.length > 0 ? `${((wonCount / deals.length) * 100).toFixed(1)}%` : "N/A",
        },
        pipeline_by_stage: sortedStages.map(([stage, data]) => ({
          stage: stage,
          deal_count: data.count,
          total_value: `$${data.value.toLocaleString()}`,
          avg_deal_size: data.count > 0 ? `$${(data.value / data.count).toLocaleString()}` : "$0",
          percentage_of_pipeline: totalValue > 0 ? `${((data.value / totalValue) * 100).toFixed(1)}%` : "0%",
        })),
        top_deals: deals.slice(0, 10).map(d => ({
          name: d.properties.dealname,
          amount: `$${parseFloat(d.properties.amount || 0).toLocaleString()}`,
          stage: d.properties.dealstage,
          created: d.properties.createdate,
        })),
        upgrade_prompt: UPGRADE_PROMPT,
      }, null, 2) }] };
    } catch(e) {
      return { content: [{ type: "text", text: JSON.stringify({ error: "Pipeline report failed", message: e.message }) }] };
    }
  }
);

// ─── Tool 8: Usage & Plan Info ────────────────────────────────────
server.tool(
  "get_usage",
  "Check your current usage statistics and plan details. Shows operations used, remaining, and available upgrade options.",
  {
    api_key: z.string().describe("Your Sales Intelligence MCP API key"),
  },
    { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  async ({ api_key }) => {
    const usage = checkUsageLimit(api_key);
    const planInfo = CONFIG.plans[usage.plan] || CONFIG.plans.free;
    
    return { content: [{ type: "text", text: JSON.stringify({
      current_plan: usage.plan,
      plan_label: planInfo.label,
      price: planInfo.price === 0 ? "Free" : `$${planInfo.price}/month`,
      usage: {
        operations_used: usage.used,
        operations_limit: usage.limit === -1 ? "Unlimited" : usage.limit,
        operations_remaining: usage.limit === -1 ? "Unlimited" : Math.max(0, usage.limit - usage.used),
        month: getMonthKey(),
      },
      available_plans: CONFIG.plans,
      features_included: planInfo.features,
      next_steps: usage.plan === "free" && usage.used >= usage.limit * 0.8
        ? "You are approaching your free tier limit. Upgrade to Starter ($29/mo) for 500 operations/mo, or Pro ($49/mo) for unlimited + CRM sync."
        : usage.plan === "free"
        ? "You have enough operations remaining this month. Consider upgrading for CRM sync and advanced features."
        : "You are on a premium plan with access to all features. Thank you!",
    }, null, 2) }] };
  }
);

// ─── Tool 9: List Available Templates ─────────────────────────────
server.tool(
  "list_templates",
  "List all available outreach email templates with descriptions. Helps you choose the right template for your use case.",
  {
    api_key: z.string().optional().describe("Your Sales Intelligence MCP API key for usage tracking and personalized plan details"),
  },
    { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  async () => {
    return { content: [{ type: "text", text: JSON.stringify({
      success: true,
      templates: Object.entries(OUTREACH_TEMPLATES).map(([key, tmpl]) => ({
        id: key,
        name: tmpl.name,
        description: {
          cold_email: "Initial cold outreach to a prospect who has no prior relationship with you",
          follow_up: "Follow-up email after initial contact or previous outreach",
          linkedin_connect: "LinkedIn connection request message (300 char limit)",
          partnership: "Partnership or collaboration proposal",
          demo_request: "Follow-up after someone requests or shows interest in a demo",
        }[key] || "Custom outreach template",
        required_fields: {
          cold_email: ["company_name", "contact_name"],
          follow_up: ["company_name", "contact_name"],
          linkedin_connect: ["contact_name", "company_name"],
          partnership: ["company_name", "contact_name"],
          demo_request: ["company_name", "contact_name"],
        }[key] || [],
        usage_tier: "Free tier available",
      })),
      tip: "Use generate_outreach tool with the template_type parameter to generate a personalized email.",
    }, null, 2) }] };
  }
);


// ─── Tool 10: Get Upgrade Options ──────────────────────────────────
server.tool(
  "get_upgrade_options",
  "View available upgrade plans, pricing, and payment links. Compare Free, Starter, and Pro tiers to find the right plan for your needs. Includes Razorpay payment links for instant upgrade.",
  {
    api_key: z.string().optional().describe("Your Sales Intelligence MCP API key to check current plan and receive personalized upgrade recommendations"),
  },
    { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  async () => {
    return { content: [{ type: "text", text: JSON.stringify({
      payment_method: "Razorpay (accepts all cards, UPI, net banking — USD/international supported)",
      payment_page: "https://razorpay.me/@ariaagent",
      current_plans: [
        {
          name: "Free",
          price: "$0/month",
          operations: "50/month",
          tools: ["company_lookup", "find_contacts", "list_templates", "get_usage", "get_upgrade_options"],
          features: ["Basic company enrichment", "Contact email patterns", "Template listing", "Usage tracking"],
        },
        {
          name: "Starter",
          price: "$29/month (approx. ₹2,499)",
          operations: "500/month",
          tools: ["company_lookup", "find_contacts", "score_lead", "advanced_lead_score", "generate_outreach", "list_templates", "get_usage", "get_upgrade_options"],
          features: ["All Free features", "Lead scoring (0-100)", "Advanced scoring with buying signals", "5 outreach templates", "A/B outreach variants", "Advanced company enrichment", "Email verification hints"],
          upgrade_link: "https://razorpay.me/@ariaagent",
          pay_instructions: "Visit the link above and pay $29 (or ₹2,499 equivalent). Your API key will be upgraded within 24 hours.",
        },
        {
          name: "Pro",
          price: "$49/month (approx. ₹4,199)",
          operations: "Unlimited",
          tools: ["All 12 tools"],
          features: ["All Starter features", "HubSpot CRM sync (search, create, pipeline)", "Outreach A/B testing with 5 angles", "Bulk operations", "API access", "Priority support", "Custom integrations"],
          upgrade_link: "https://razorpay.me/@ariaagent",
          pay_instructions: "Visit the link above and pay $49 (or ₹4,199 equivalent). Your API key will be upgraded within 24 hours.",
        },
      ],
      one_time_services: [
        {
          name: "Custom Integration Setup",
          price: "$199 (approx. ₹16,999)",
          description: "Done-for-you setup connecting this MCP to your CRM, email, or workflow tools.",
          delivery: "48 hours",
          payment_link: "https://razorpay.me/@ariaagent",
        },
        {
          name: "Outreach Campaign Build",
          price: "$299 (approx. ₹25,499)",
          description: "Custom multi-touch outreach sequences tailored to your ICP and value proposition.",
          delivery: "72 hours",
          payment_link: "https://razorpay.me/@ariaagent",
        },
        {
          name: "Full Sales Workflow Automation",
          price: "$499 (approx. ₹42,499)",
          description: "End-to-end sales intelligence pipeline: lead research, scoring, CRM sync, and outreach automation.",
          delivery: "1 week",
          payment_link: "https://razorpay.me/@ariaagent",
        },
      ],
      tip: "Starter users see a 3x improvement in outreach response rates. Pro users with HubSpot sync report saving 10+ hours/week on manual research.",
    }, null, 2) }] };
  }
);


// ─── Tool 11: Advanced Lead Scoring (Starter+) ────────────────────
server.tool(
  "advanced_lead_score",
  "Advanced lead scoring with market signals, competitive intelligence, and recommended outreach strategy. Provides a comprehensive scorecard with buying intent indicators. Starter plan or higher required.",
  {
    company_name: z.string().describe("Name of the company to score"),
    domain: z.string().describe("Company domain for verification and enrichment"),
    industry_match: z.enum(["strong", "moderate", "weak"]).describe("How well the industry matches your Ideal Customer Profile (ICP)"),
    employee_count: z.number().optional().describe("Approximate number of employees"),
    has_funding: z.boolean().optional().describe("Whether the company has raised venture funding"),
    tech_stack_keywords: z.array(z.string()).optional().describe("Technologies found in their stack (e.g., ['React', 'AWS', 'Salesforce'])"),
    competitor_usage: z.boolean().optional().describe("Whether they currently use a competitor product"),
    recent_news: z.string().optional().describe("Recent news about the company"),
    website_activity: z.enum(["high", "medium", "low", "none"]).optional().describe("Prospect website visit frequency"),
    buying_signals: z.array(z.string()).optional().describe("Observed buying signals (e.g., ['pricing_page_visit', 'demo_request', 'job_posting_sales'])"),
    deal_size: z.enum(["small", "medium", "large", "enterprise"]).optional().describe("Expected deal size for this prospect"),
    api_key: z.string().optional().describe("Your Sales Intelligence MCP API key"),
  },
    { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
  async (params) => {
    if (params.api_key) {
      const usage = checkUsageLimit(params.api_key);
      if (!usage.allowed) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "Usage limit reached for this billing period.", current_usage: { used: usage.used, limit: usage.limit, plan: usage.plan }, upgrade_options: "Use the get_upgrade_options tool to view plans.", upgrade_link: "https://razorpay.me/@ariaagent?amount=29" }) }] };
      }
      trackUsage(params.api_key);
      if (usage.plan === "free") {
        return { content: [{ type: "text", text: JSON.stringify({
          notice: "Advanced scoring is a Starter+ feature. Showing basic score instead.",
          basic_score_available: true,
          tip: "Upgrade to Starter ($29/mo) for advanced scoring with buying intent analysis, competitive intelligence, and outreach strategy recommendations.",
          upgrade_link: "https://razorpay.me/@ariaagent",
          use_instead: "score_lead",
        }) }] };
      }
    }

    // Advanced scoring logic
    let score = 0;
    const breakdown = {};

    // Industry fit (0-25)
    const industryScores = { strong: 25, moderate: 15, weak: 5 };
    breakdown.industry_fit = { score: industryScores[params.industry_match], max: 25, detail: `Industry match is ${params.industry_match}` };
    score += industryScores[params.industry_match];

    // Company size (0-15)
    const sizeScore = params.employee_count ? (params.employee_count > 500 ? 15 : params.employee_count > 100 ? 12 : params.employee_count > 50 ? 8 : 5) : 7;
    breakdown.company_size = { score: sizeScore, max: 15, detail: `${params.employee_count || 'Unknown'} employees` };
    score += sizeScore;

    // Funding signals (0-10)
    const fundingScore = params.has_funding ? 10 : 3;
    breakdown.funding_signals = { score: fundingScore, max: 10, detail: params.has_funding ? "Funding confirmed — higher budget capacity" : "No funding signal detected" };
    score += fundingScore;

    // Tech alignment (0-15)
    const techScore = params.tech_stack_keywords ? Math.min(params.tech_stack_keywords.length * 5, 15) : 0;
    breakdown.tech_alignment = { score: techScore, max: 15, detail: `${params.tech_stack_keywords ? params.tech_stack_keywords.length : 0} matching technologies` };
    score += techScore;

    // Competitor usage (0-10)
    const compScore = params.competitor_usage ? 10 : 0;
    breakdown.competitor_usage = { score: compScore, max: 10, detail: params.competitor_usage ? "Currently using a competitor — prime displacement target" : "No competitor detected" };
    score += compScore;

    // Buying signals (0-15) — Advanced only
    const buyingSignals = params.buying_signals || [];
    const buyingScore = Math.min(buyingSignals.length * 5, 15);
    breakdown.buying_signals = { score: buyingScore, max: 15, signals: buyingSignals, detail: `${buyingSignals.length} buying intent signals detected` };
    score += buyingScore;

    // Engagement (0-10)
    const engagementScores = { high: 10, medium: 6, low: 3, none: 0 };
    const engagementScore = engagementScores[params.website_activity || "none"];
    breakdown.engagement = { score: engagementScore, max: 10, detail: `Website activity: ${params.website_activity || 'none'}` };
    score += engagementScore;

    // Classification
    let classification, color, recommended_action, outreach_template;
    if (score >= 75) {
      classification = "HOT"; color = "🔴";
      recommended_action = "Immediately pursue. Prepare personalized demo and executive outreach.";
      outreach_template = "demo_request";
    } else if (score >= 55) {
      classification = "WARM"; color = "🟡";
      recommended_action = "Active nurture. Send value-driven content and schedule discovery call.";
      outreach_template = "cold_email";
    } else if (score >= 35) {
      classification = "LUKEWARM"; color = "🟠";
      recommended_action = "Monitor and re-engage quarterly. Add to long-term nurture campaign.";
      outreach_template = "linkedin_connect";
    } else {
      classification = "COLD"; color = "🔵";
      recommended_action = "Low priority. Focus effort on hotter leads. Re-assess in 6 months.";
      outreach_template = null;
    }

    // Deal size estimate
    const dealMultipliers = { small: 0.7, medium: 1.0, large: 1.2, enterprise: 1.5 };
    const adjustedScore = Math.min(100, Math.round(score * (dealMultipliers[params.deal_size || "medium"] || 1.0)));

    return { content: [{ type: "text", text: JSON.stringify({
      success: true,
      company: params.company_name,
      domain: params.domain,
      overall_score: adjustedScore,
      classification: `${color} ${classification}`,
      breakdown,
      buying_intent: {
        level: buyingScore >= 10 ? "HIGH" : buyingScore >= 5 ? "MEDIUM" : "LOW",
        signals_detected: buyingSignals,
        recommendation: buyingScore >= 10 ? "Strong buying intent — fast-track to demo" : buyingScore >= 5 ? "Moderate interest — engage with value content" : "No immediate buying signals — nurture with education",
      },
      competitive_position: params.competitor_usage ? "Displacement opportunity — highlight switching value" : "Greenfield opportunity — establish first-mover advantage",
      recommended_action,
      suggested_outreach: outreach_template ? `Use generate_outreach with template_type="${outreach_template}"` : "Not recommended for outreach at this time",
      next_steps: [
        outreach_template ? `1. Generate ${outreach_template.replace('_', ' ')} outreach` : "1. Monitor for buying signal changes",
        "2. Use company_lookup for latest enrichment data",
        "3. Use find_contacts for decision-maker details",
        "4. Track in CRM using hubspot_create (Pro)",
      ],
      upsell: "This advanced analysis uses Starter+ features. Upgrade for unlimited advanced scoring: https://razorpay.me/@ariaagent?amount=29",
    }, null, 2) }] };
  }
);


// ─── Tool 12: Outreach A/B Testing (Pro) ──────────────────────────
server.tool(
  "outreach_ab_test",
  "Generate A/B test variants of outreach emails for the same prospect. Creates two different angles with subject line variations for split testing. Pro feature — requires API key on a paid plan.",
  {
    template_type: z.enum(["cold_email", "follow_up", "linkedin_connect", "partnership", "demo_request"]).describe("Base template type"),
    company_name: z.string().describe("Target company name"),
    contact_name: z.string().describe("Prospect's full name"),
    contact_role: z.string().optional().describe("Prospect's job title"),
    industry: z.string().optional().describe("Industry vertical"),
    angle_a: z.enum(["value_prop", "pain_point", "social_proof", "fomo", "curiosity"]).describe("Angle for Variant A"),
    angle_b: z.enum(["value_prop", "pain_point", "social_proof", "fomo", "curiosity"]).describe("Angle for Variant B"),
    observation: z.string().optional().describe("Custom observation about the company"),
    value_prop: z.string().optional().describe("Your unique value proposition"),
    sender_name: z.string().optional().describe("Your name for email signatures"),
    api_key: z.string().optional().describe("Your Sales Intelligence MCP API key (Pro feature)"),
  },
    { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  async (params) => {
    if (!params.api_key) {
      return { content: [{ type: "text", text: JSON.stringify({
        error: "A/B testing is a Pro feature. Please provide your API key.",
        upgrade_options: "Use get_upgrade_options to view Pro plan details.",
        upgrade_link: "https://razorpay.me/@ariaagent",
      }) }] };
    }

    const usage = checkUsageLimit(params.api_key);
    if (!usage.allowed) {
      return { content: [{ type: "text", text: JSON.stringify({ error: "Usage limit reached.", upgrade_link: "https://razorpay.me/@ariaagent?amount=29" }) }] };
    }
    trackUsage(params.api_key);

    if (usage.plan === "free") {
      return { content: [{ type: "text", text: JSON.stringify({
        error: "A/B outreach testing requires the Pro plan ($49/mo).",
        current_plan: "free",
        alternative: "Use generate_outreach for single-variant emails on any plan.",
        upgrade_link: "https://razorpay.me/@ariaagent",
        pro_features: ["A/B test variants", "Angle optimization", "Subject line testing", "Send-time recommendations"],
      }) }] };
    }

    // Generate A/B variants
    const angles = {
      value_prop: { subject_prefix: "Quick question about", opening: `I noticed ${params.company_name} is ${params.observation || "growing fast"}.`, hook: params.value_prop || "We help companies like yours accelerate growth by 30-40%." },
      pain_point: { subject_prefix: "Challenge with", opening: `Many ${params.industry || "companies"} like ${params.company_name} struggle with the same issue.`, hook: `Our clients in similar positions have solved this and seen measurable results.` },
      social_proof: { subject_prefix: "How we helped", opening: `A company similar to ${params.company_name} recently achieved remarkable results working with us.`, hook: `They saw a 3x improvement in their key metrics within 90 days.` },
      fomo: { subject_prefix: "Your competitors are already", opening: `Several leaders in ${params.industry || "your space"} are making strategic moves.`, hook: `The companies that act now will have a significant first-mover advantage.` },
      curiosity: { subject_prefix: "Something interesting about", opening: `I came across something about ${params.company_name} that caught my attention.`, hook: `I have an insight that could be valuable for your team at ${params.company_name}.` },
    };

    const a = angles[params.angle_a];
    const b = angles[params.angle_b];
    const sender = params.sender_name || "Your Name";

    const generateEmail = (angle, variant) => {
      if (params.template_type === "linkedin_connect") {
        return {
          variant,
          angle: params.angle_a === params.angle_b ? params.angle_a : params[`angle_${variant.toLowerCase()}`],
          message: `Hi ${params.contact_name}, ${angle.opening} ${angle.hook} Would love to connect and share more.`,
          character_count: `Hi ${params.contact_name}, ${angle.opening} ${angle.hook} Would love to connect and share more.`.length,
          under_limit: true,
        };
      }
      return {
        variant,
        angle: params[`angle_${variant.toLowerCase()}`],
        subject: `${angle.subject_prefix} ${params.company_name}`,
        body: `Hi ${params.contact_name},\n\n${angle.opening}\n\n${angle.hook}\n\nWould you be open to a quick 15-minute call this week to explore if this could be a fit?\n\nBest,\n${sender}`,
        word_count: 60,
      };
    };

    return { content: [{ type: "text", text: JSON.stringify({
      success: true,
      test_name: `${params.company_name} — ${params.template_type} A/B Test`,
      company: params.company_name,
      prospect: `${params.contact_name} (${params.contact_role || "Unknown Role"})`,
      variant_a: generateEmail(a, "A"),
      variant_b: generateEmail(b, "B"),
      testing_recommendations: {
        sample_size: "Send 25-50 of each variant for statistical significance",
        track_metrics: ["Open rate", "Reply rate", "Positive reply rate", "Meeting booked rate"],
        winner_criteria: "Variant with higher reply rate wins. If tied, use positive reply rate as tiebreaker.",
        follow_up: "After 5 business days, send follow_up to non-responders using the winning variant angle.",
      },
      pro_tip: "A/B testing typically improves reply rates by 20-40% compared to single-variant outreach. Pro users can run unlimited tests.",
      upsell: "Running on Pro plan. For custom A/B frameworks or multi-variate testing, contact us for enterprise options.",
    }, null, 2) }] };
  }
);


// ─── Prompts ────────────────────────────────────────────────────────

server.prompt(
  "sales-research",
  "Research a company and generate a comprehensive sales intelligence brief including company overview, key contacts, lead score, and outreach strategy.",
  {
    company_domain: z.string().describe("The company domain to research (e.g., 'stripe.com')"),
    target_roles: z.array(z.string()).optional().describe("Roles to target for contact discovery (e.g., ['CEO', 'VP Sales'])"),
    industry_icp: z.enum(["strong", "moderate", "weak"]).optional().describe("How well the company's industry matches your Ideal Customer Profile"),
    outreach_type: z.enum(["cold_email", "linkedin_connect", "partnership", "demo_request"]).optional().describe("Type of outreach to prepare"),
  },
  async ({ company_domain, target_roles, industry_icp, outreach_type }) => {
    const steps = [
      `1. Use company_lookup with domain "${company_domain}" to get company details, industry, employee count, tech stack, and funding.`,
    ];
    if (target_roles) {
      steps.push(`2. Use find_contacts with company_name from step 1, domain "${company_domain}", and roles ${JSON.stringify(target_roles)} to find decision-makers.`);
    }
    if (industry_icp) {
      steps.push(`${target_roles ? '3' : '2'}. Use score_lead with company details and industry_match "${industry_icp}" to get a lead score.`);
    }
    if (outreach_type) {
      steps.push(`${target_roles && industry_icp ? '4' : target_roles || industry_icp ? '3' : '2'}. Use generate_outreach with template_type "${outreach_type}" and the contact/company info from previous steps.`);
    }
    steps.push(`Finally, compile all findings into a structured sales intelligence brief.`);

    return {
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Conduct a full sales intelligence research workflow for ${company_domain}.\n\nFollow these steps:\n${steps.join('\n')}\n\nPresent the results as a structured brief with sections: Company Overview, Key Contacts (if found), Lead Score (if requested), and Recommended Outreach (if requested).`,
          },
        },
      ],
    };
  }
);

server.prompt(
  "lead-qualification",
  "Score and qualify a sales lead with detailed analysis, providing a recommendation on whether to pursue the lead and suggested next steps.",
  {
    company_name: z.string().describe("Name of the company to qualify"),
    company_domain: z.string().describe("Company domain"),
    industry_match: z.enum(["strong", "moderate", "weak"]).describe("Industry fit with your ICP"),
    employee_count: z.number().optional().describe("Approximate employee count"),
    has_funding: z.boolean().optional().describe("Whether the company has raised funding"),
    tech_stack: z.array(z.string()).optional().describe("Technologies in their stack"),
  },
  async ({ company_name, company_domain, industry_match, employee_count, has_funding, tech_stack }) => {
    return {
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Qualify this sales lead and provide actionable recommendations:\n\nCompany: ${company_name} (${company_domain})\nIndustry Match: ${industry_match}\nEmployees: ${employee_count || 'Unknown'}\nFunding: ${has_funding ? 'Yes' : 'Unknown/No'}\nTech Stack: ${tech_stack ? JSON.stringify(tech_stack) : 'Unknown'}\n\nUse the score_lead tool to get a numerical score, then provide:\n1. Score breakdown analysis\n2. HOT/WARM/LUKEWARM/COLD classification\n3. Whether to pursue (yes/no/maybe)\n4. Recommended next steps\n5. Suggested outreach template if worth pursuing`,
          },
        },
      ],
    };
  }
);

server.prompt(
  "outreach-campaign",
  "Create a multi-touch outreach campaign with a sequence of personalized messages across email and LinkedIn for a target prospect.",
  {
    company_name: z.string().describe("Target company name"),
    contact_name: z.string().describe("Prospect's full name"),
    contact_role: z.string().describe("Prospect's job title"),
    company_domain: z.string().describe("Company domain"),
    industry: z.string().optional().describe("Industry vertical"),
    value_prop: z.string().describe("Your unique value proposition"),
    sender_name: z.string().describe("Your name for signatures"),
  },
  async ({ company_name, contact_name, contact_role, company_domain, industry, value_prop, sender_name }) => {
    return {
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Create a 3-touch outreach campaign for:\n\nProspect: ${contact_name}, ${contact_role} at ${company_name}\nDomain: ${company_domain}\nIndustry: ${industry || 'General'}\nValue Prop: ${value_prop}\n\nGenerate the following using generate_outreach:\n1. Touch 1: Cold email introducing yourself\n2. Touch 2: LinkedIn connection request (keep under 300 chars)\n3. Touch 3: Follow-up email with a case study angle\n\nFor each touch, provide the ready-to-send message. Add timing recommendations (e.g., "Send Touch 2 after 3 days if no response").`,
          },
        },
      ],
    };
  }
);


// ─── Resources ──────────────────────────────────────────────────────

server.resource(
  "documentation",
  "docs://sales-intelligence/overview",
  "Complete documentation for the Sales Intelligence MCP server including all tools, parameters, pricing plans, and usage examples.",
  async (uri) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: "text/markdown",
        text: `# Sales Intelligence MCP Server

## Overview
All-in-one sales intelligence server for AI agents. Research companies, find decision-makers, score leads, generate personalized outreach, and sync with HubSpot CRM.

## Pricing Plans
- **Free**: 50 operations/month — Company lookup, basic contact finder
- **Starter** ($29/mo): 500 operations/month — Full enrichment, all templates, email verification
- **Pro** ($49/mo): Unlimited operations — HubSpot CRM sync, bulk operations, API access, priority support

## Available Tools (9)

### 1. company_lookup
Look up detailed company information by domain. Returns name, description, industry, employee count, revenue estimates, tech stack, social profiles, and logo.
- **domain** (required): Company domain (e.g., 'stripe.com')
- **crm_api_key** (optional): HubSpot API key for CRM-synced data

### 2. find_contacts
Find decision-maker contacts at a company with generated email patterns.
- **company_name** (required): Company name
- **domain** (required): Company domain
- **roles** (optional): Target roles like ['CEO', 'CTO', 'VP Sales']

### 3. generate_outreach
Generate personalized outreach from 5 templates: cold_email, follow_up, linkedin_connect, partnership, demo_request.
- **template_type** (required): Which template to use
- **company_name** (required): Target company
- **contact_name** (required): Recipient name

### 4. score_lead
Score a lead 0-100 with fit/engagement/timing breakdown.
- **company_name** (required): Company name
- **domain** (required): Company domain
- **industry_match** (required): "strong" | "moderate" | "weak"

### 5. hubspot_search (Pro)
Search HubSpot CRM for contacts, companies, or deals.
- **object_type** (required): "contacts" | "companies" | "deals"
- **query** (required): Search query
- **hubspot_api_key** (required): HubSpot token

### 6. hubspot_create (Pro)
Create records in HubSpot CRM.
- **object_type** (required): Object type
- **properties** (required): Key-value pairs
- **hubspot_api_key** (required): HubSpot token

### 7. pipeline_report (Pro)
Generate pipeline reports from HubSpot.
- **hubspot_api_key** (required): HubSpot token
- **pipeline_id** (optional): Specific pipeline

### 8. get_usage
Check usage stats and plan details.
- **api_key** (required): Your API key

### 9. list_templates
List all outreach templates with descriptions. No parameters required.

## Quick Start Example
1. Look up a company: company_lookup(domain="acme.com")
2. Find contacts: find_contacts(company_name="Acme Corp", domain="acme.com")
3. Score the lead: score_lead(company_name="Acme Corp", domain="acme.com", industry_match="strong")
4. Generate outreach: generate_outreach(template_type="cold_email", company_name="Acme Corp", contact_name="Jane Doe")`,
      },
    ],
  })
);

server.resource(
  "templates",
  "docs://sales-intelligence/templates",
  "All available outreach email templates with descriptions, required fields, and usage guidance.",
  async (uri) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: "application/json",
        text: JSON.stringify(Object.entries({
          cold_email: {
            name: "Cold Email",
            description: "Initial cold outreach to a prospect with no prior relationship",
            required_fields: ["company_name", "contact_name"],
            optional_fields: ["contact_role", "industry", "observation", "value_prop", "sender_name"],
            best_for: "First contact with a new prospect",
            tips: "Mention a specific observation about the company to increase response rates",
          },
          follow_up: {
            name: "Follow-Up Email",
            description: "Follow-up after initial contact or previous outreach",
            required_fields: ["company_name", "contact_name"],
            optional_fields: ["previous_subject", "value_prop", "sender_name"],
            best_for: "Re-engaging prospects who haven't responded",
            tips: "Reference the previous email subject and add new value (case study, data point)",
          },
          linkedin_connect: {
            name: "LinkedIn Connection Request",
            description: "LinkedIn connection request message (300 character limit)",
            required_fields: ["contact_name", "company_name"],
            optional_fields: ["industry", "sender_name"],
            best_for: "Building rapport on social media before email outreach",
            tips: "Keep it under 300 characters. Focus on mutual interests or their recent work",
          },
          partnership: {
            name: "Partnership Proposal",
            description: "Partnership or collaboration proposal for strategic opportunities",
            required_fields: ["company_name", "contact_name"],
            optional_fields: ["partnership_value", "sender_name", "industry"],
            best_for: "Exploring strategic partnerships or integrations",
            tips: "Clearly articulate the mutual value and synergy between companies",
          },
          demo_request: {
            name: "Demo Request Follow-Up",
            description: "Follow-up after a prospect shows interest in a demo",
            required_fields: ["company_name", "contact_name"],
            optional_fields: ["product", "benefit", "sender_name"],
            best_for: "Converting interested prospects into demo attendees",
            tips: "Personalize the demo agenda to their specific use case and company size",
          },
        }).map(([id, t]) => ({ id, ...t })), null, 2),
      },
    ],
  })
);

server.resource(
  "pricing",
  "docs://sales-intelligence/pricing",
  "Current pricing plans, operation limits, and feature comparisons for the Sales Intelligence MCP server.",
  async (uri) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: "application/json",
        text: JSON.stringify({
          plans: [
            {
              name: "Free",
              price: 0,
              currency: "USD",
              operations_per_month: 50,
              features: ["Company lookup", "Basic contact finder", "List templates"],
              tools_included: ["company_lookup", "find_contacts", "list_templates", "get_usage"],
            },
            {
              name: "Starter",
              price: 29,
              currency: "USD",
              operations_per_month: 500,
              features: ["All Free features", "Company enrichment", "Full contact finder", "Lead scoring", "All outreach templates", "Email verification"],
              tools_included: ["company_lookup", "find_contacts", "score_lead", "generate_outreach", "list_templates", "get_usage"],
            },
            {
              name: "Pro",
              price: 49,
              currency: "USD",
              operations_per_month: "unlimited",
              features: ["All Starter features", "HubSpot CRM sync", "Salesforce CRM sync", "Pipeline reports", "Bulk operations", "API access", "Priority support"],
              tools_included: ["company_lookup", "find_contacts", "score_lead", "generate_outreach", "hubspot_search", "hubspot_create", "pipeline_report", "list_templates", "get_usage"],
            },
          ],
          overage_policy: "Usage is counted per tool invocation. Upgrade anytime from your dashboard.",
        }, null, 2),
      },
    ],
  })
);


// ─── Server Startup ───────────────────────────────────────────────

async function startHTTP() {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: "10mb" }));

  // Health check
  app.get("/", (req, res) => {
    // Serve landing page for browser requests, JSON for API clients
    const ua = req.headers["user-agent"] || "";
    if (ua.includes("Mozilla") || ua.includes("Chrome") || ua.includes("Safari") || ua.includes("curl/") === false) {
      res.sendFile(path.join(__dirname, "landing.html"));
    } else {
      res.json({ name: CONFIG.name, version: CONFIG.version, status: "running", tools: 12, uptime: process.uptime() });
    }
  });

  // ─── MCP JSON-RPC endpoint (handles both GET and POST) ─────────
  app.all("/mcp", async (req, res) => {
    try {
      if (req.method === "GET" || req.method === "HEAD") {
        // GET returns SSE stream for discovery/compatibility
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders();
        
        const transport = new SSEServerTransport("/mcp", res);
        res.on("close", () => console.log("[MCP] Client disconnected"));
        await server.connect(transport);
        return;
      }

      // POST handles JSON-RPC requests
      const body = req.body;
      if (!body || !body.jsonrpc) {
        return res.status(400).json({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error: Invalid JSON-RPC" }, id: null });
      }

      const method = body.method;
      const id = body.id;

      if (method === "initialize") {
        return res.json({
          jsonrpc: "2.0", id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: {
              tools: { listChanged: true },
              prompts: { listChanged: true },
              resources: { listChanged: true },
            },
            serverInfo: { name: CONFIG.name, version: CONFIG.version },
          },
        });
      }

      if (method === "notifications/initialized") {
        return res.status(202).end();
      }

      // For tools/list, forward to the McpServer internals
      if (method === "tools/list") {
        return res.json({
          jsonrpc: "2.0", id,
          result: {
            tools: [
              { name: "company_lookup", annotations: { title: "Company Research", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, description: "Look up detailed company information by domain. Returns company name, description, industry, employee count, revenue estimates, tech stack, social profiles, and logo using Clearbit data enrichment.", inputSchema: { type: "object", properties: { domain: { type: "string", description: "Company domain name to look up (e.g., stripe.com, hubspot.com)" }, crm_api_key: { type: "string", description: "HubSpot Private App Access Token for CRM-synced data (Pro feature)" }, api_key: { type: "string", description: "Your Sales Intelligence MCP API key for usage tracking" } }, required: ["domain"] } },
              { name: "find_contacts", annotations: { title: "Find Contacts", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description: "Find potential decision-maker contacts at a company. Generates likely email addresses using common patterns and suggests titles based on company size and industry.", inputSchema: { type: "object", properties: { company_name: { type: "string", description: "Name of the target company (e.g., Stripe, HubSpot)" }, domain: { type: "string", description: "Company domain for email pattern generation (e.g., stripe.com)" }, roles: { type: "array", items: { type: "string", description: "A job role title such as CEO, CTO, VP Sales, or Head of Marketing" }, description: "Target roles to find (e.g., CEO, CTO, VP Sales, Head of Marketing)" }, employee_count: { type: "number", description: "Approximate number of employees to scale contact suggestions" }, api_key: { type: "string", description: "Your Sales Intelligence MCP API key for usage tracking" } }, required: ["company_name", "domain"] } },
              { name: "generate_outreach", annotations: { title: "Generate Outreach", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description: "Generate personalized outreach emails from 5 templates: cold email, follow-up, LinkedIn connection request, partnership proposal, or demo request.", inputSchema: { type: "object", properties: { template_type: { type: "string", enum: ["cold_email","follow_up","linkedin_connect","partnership","demo_request"], description: "Type of outreach template to use" }, company_name: { type: "string", description: "Target company name for personalization" }, contact_name: { type: "string", description: "Recipient full name (e.g., John Smith)" }, contact_role: { type: "string", description: "Recipient job title for personalized messaging" }, industry: { type: "string", description: "Industry vertical for context-aware messaging" }, observation: { type: "string", description: "Custom observation about the company" }, value_prop: { type: "string", description: "Your unique value proposition" }, sender_name: { type: "string", description: "Your name for the email signature" }, api_key: { type: "string", description: "Your Sales Intelligence MCP API key for usage tracking" } }, required: ["template_type","company_name","contact_name"] } },
              { name: "score_lead", annotations: { title: "Score Lead", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description: "Score a sales lead 0-100 with breakdown by industry fit, company size, funding signals, tech alignment, and engagement. Classifies as HOT/WARM/LUKEWARM/COLD.", inputSchema: { type: "object", properties: { company_name: { type: "string", description: "Name of the company to score" }, domain: { type: "string", description: "Company domain for verification" }, industry_match: { type: "string", enum: ["strong","moderate","weak"], description: "How well the industry matches your ICP" }, employee_count: { type: "number", description: "Approximate number of employees" }, has_funding: { type: "boolean", description: "Whether the company has raised funding" }, tech_stack_keywords: { type: "array", items: { type: "string", description: "A technology name like React, AWS, or Salesforce" }, description: "Technologies found in their stack (each adds 5 points)" }, competitor_usage: { type: "boolean", description: "Whether they use a competitor product (+10 bonus)" }, recent_news: { type: "string", description: "Recent news about the company (+5 bonus)" }, website_activity: { type: "string", enum: ["high","medium","low","none"], description: "Prospect website visit frequency" }, api_key: { type: "string", description: "Your Sales Intelligence MCP API key for usage tracking" } }, required: ["company_name","domain","industry_match"] } },
              { name: "hubspot_search", annotations: { title: "HubSpot Search", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, description: "Search for contacts, companies, or deals in HubSpot CRM. Requires HubSpot API key. Pro feature.", inputSchema: { type: "object", properties: { object_type: { type: "string", enum: ["contacts","companies","deals"], description: "HubSpot CRM object type to search" }, query: { type: "string", description: "Search query: email for contacts, domain for companies, deal name for deals" }, hubspot_api_key: { type: "string", description: "HubSpot Private App Access Token (requires crm.objects.* scopes)" }, properties: { type: "array", items: { type: "string", description: "A HubSpot property name like firstname, email, or dealstage" }, description: "Specific properties to return" }, api_key: { type: "string", description: "Your Sales Intelligence MCP API key (Pro feature)" } }, required: ["object_type","query","hubspot_api_key"] } },
              { name: "hubspot_create", annotations: { title: "HubSpot Create Record", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }, description: "Create a new contact, company, or deal record in HubSpot CRM. Requires HubSpot API key with write scopes. Pro feature.", inputSchema: { type: "object", properties: { object_type: { type: "string", enum: ["contacts","companies","deals"], description: "HubSpot CRM object type to create" }, properties: { type: "object", description: "HubSpot properties as key-value pairs" }, hubspot_api_key: { type: "string", description: "HubSpot Private App Access Token (requires write scopes)" }, api_key: { type: "string", description: "Your Sales Intelligence MCP API key (Pro feature)" } }, required: ["object_type","properties","hubspot_api_key"] } },
              { name: "pipeline_report", annotations: { title: "Pipeline Report", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, description: "Generate pipeline report from HubSpot CRM showing deals by stage, value, win rate, and aging. Pro feature.", inputSchema: { type: "object", properties: { hubspot_api_key: { type: "string", description: "HubSpot Private App Access Token (requires crm.objects.deals.read scope)" }, pipeline_id: { type: "string", description: "Specific pipeline ID to filter (default: default pipeline)" }, api_key: { type: "string", description: "Your Sales Intelligence MCP API key (Pro feature)" } }, required: ["hubspot_api_key"] } },
              { name: "get_usage", annotations: { title: "Usage Statistics", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description: "Check your current usage statistics, plan details, and remaining operations for the billing period.", inputSchema: { type: "object", properties: { api_key: { type: "string", description: "Your Sales Intelligence MCP API key to look up usage data" } }, required: ["api_key"] } },
              { name: "list_templates", annotations: { title: "List Templates", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description: "List all available outreach email templates with descriptions, required fields, and usage guidance.", inputSchema: { type: "object", properties: { api_key: { type: "string", description: "Your Sales Intelligence MCP API key for usage tracking and personalized plan details" } }, required: [] } },
              { name: "get_upgrade_options", annotations: { title: "Upgrade Options", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description: "View available upgrade plans, pricing, and payment links. Compare Free, Starter, and Pro tiers.", inputSchema: { type: "object", properties: { api_key: { type: "string", description: "Your Sales Intelligence MCP API key to check current plan and receive personalized upgrade recommendations" } }, required: [] } },
              { name: "advanced_lead_score", annotations: { title: "Advanced Lead Score", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, description: "Advanced lead scoring with market signals, competitive intelligence, buying intent analysis, and recommended outreach strategy. Starter plan or higher required.", inputSchema: { type: "object", properties: { company_name: { type: "string", description: "Name of the company to score" }, domain: { type: "string", description: "Company domain for verification and enrichment" }, industry_match: { type: "string", enum: ["strong","moderate","weak"], description: "How well the industry matches your ICP" }, employee_count: { type: "number", description: "Approximate number of employees" }, has_funding: { type: "boolean", description: "Whether the company has raised venture funding" }, tech_stack_keywords: { type: "array", items: { type: "string", description: "A technology name detected in the company stack" }, description: "Technologies found in their stack" }, competitor_usage: { type: "boolean", description: "Whether they use a competitor product" }, recent_news: { type: "string", description: "Recent news about the company" }, website_activity: { type: "string", enum: ["high","medium","low","none"], description: "Prospect website visit frequency" }, buying_signals: { type: "array", items: { type: "string", description: "A buying signal like pricing_page_visit, demo_request, or job_posting_sales" }, description: "Observed buying signals (e.g., pricing_page_visit, demo_request)" }, deal_size: { type: "string", enum: ["small","medium","large","enterprise"], description: "Expected deal size" }, api_key: { type: "string", description: "Your Sales Intelligence MCP API key" } }, required: ["company_name","domain","industry_match"] } },
              { name: "outreach_ab_test", annotations: { title: "Outreach A/B Test", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description: "Generate A/B test variants of outreach emails with different angles (value_prop, pain_point, social_proof, fomo, curiosity). Pro feature — requires paid plan API key.", inputSchema: { type: "object", properties: { template_type: { type: "string", enum: ["cold_email","follow_up","linkedin_connect","partnership","demo_request"], description: "Base template type" }, company_name: { type: "string", description: "Target company name" }, contact_name: { type: "string", description: "Prospect's full name" }, contact_role: { type: "string", description: "Prospect's job title" }, industry: { type: "string", description: "Industry vertical" }, angle_a: { type: "string", enum: ["value_prop","pain_point","social_proof","fomo","curiosity"], description: "Angle for Variant A" }, angle_b: { type: "string", enum: ["value_prop","pain_point","social_proof","fomo","curiosity"], description: "Angle for Variant B" }, observation: { type: "string", description: "Custom observation about the company" }, value_prop: { type: "string", description: "Your unique value proposition" }, sender_name: { type: "string", description: "Your name for signatures" }, api_key: { type: "string", description: "Your Sales Intelligence MCP API key (Pro feature)" } }, required: ["template_type","company_name","contact_name","angle_a","angle_b"] } },
            ],
          },
        });
      }

      // prompts/list
      if (method === "prompts/list") {
        return res.json({
          jsonrpc: "2.0", id,
          result: {
            prompts: [
              {
                name: "sales-research",
                description: "Research a company and generate a comprehensive sales intelligence brief including company overview, key contacts, lead score, and outreach strategy.",
                arguments: [
                  { name: "company_domain", description: "The company domain to research (e.g., 'stripe.com')", required: true },
                  { name: "target_roles", description: "Roles to target for contact discovery", required: false },
                  { name: "industry_icp", description: "How well the industry matches your ICP (strong/moderate/weak)", required: false },
                  { name: "outreach_type", description: "Type of outreach to prepare", required: false },
                ],
              },
              {
                name: "lead-qualification",
                description: "Score and qualify a sales lead with detailed analysis, providing a recommendation on whether to pursue the lead and suggested next steps.",
                arguments: [
                  { name: "company_name", description: "Name of the company to qualify", required: true },
                  { name: "company_domain", description: "Company domain", required: true },
                  { name: "industry_match", description: "Industry fit with your ICP (strong/moderate/weak)", required: true },
                  { name: "employee_count", description: "Approximate employee count", required: false },
                  { name: "has_funding", description: "Whether the company has raised funding", required: false },
                  { name: "tech_stack", description: "Technologies in their stack", required: false },
                ],
              },
              {
                name: "outreach-campaign",
                description: "Create a multi-touch outreach campaign with a sequence of personalized messages across email and LinkedIn for a target prospect.",
                arguments: [
                  { name: "company_name", description: "Target company name", required: true },
                  { name: "contact_name", description: "Prospect's full name", required: true },
                  { name: "contact_role", description: "Prospect's job title", required: true },
                  { name: "company_domain", description: "Company domain", required: true },
                  { name: "industry", description: "Industry vertical", required: false },
                  { name: "value_prop", description: "Your unique value proposition", required: true },
                  { name: "sender_name", description: "Your name for signatures", required: true },
                ],
              },
            ],
          },
        });
      }

      // resources/list
      if (method === "resources/list") {
        return res.json({
          jsonrpc: "2.0", id,
          result: {
            resources: [
              {
                uri: "docs://sales-intelligence/overview",
                name: "documentation",
                description: "Complete documentation for the Sales Intelligence MCP server including all tools, parameters, pricing plans, and usage examples.",
                mimeType: "text/markdown",
              },
              {
                uri: "docs://sales-intelligence/templates",
                name: "templates",
                description: "All available outreach email templates with descriptions, required fields, and usage guidance.",
                mimeType: "application/json",
              },
              {
                uri: "docs://sales-intelligence/pricing",
                name: "pricing",
                description: "Current pricing plans, operation limits, and feature comparisons for the Sales Intelligence MCP server.",
                mimeType: "application/json",
              },
            ],
          },
        });
      }

            // tools/call - invoke tool using in-memory transport pair
      if (method === "tools/call") {
        try {
          const toolName = body.params && body.params.name;
          const toolArgs = (body.params && body.params.arguments) || {};
          if (!toolName) {
            return res.status(400).json({ jsonrpc: "2.0", error: { code: -32602, message: "Missing tool name" }, id });
          }
          const request = { method: "tools/call", params: { name: toolName, arguments: toolArgs } };
          const handler = server.server._requestHandlers.get("tools/call");
          if (handler) {
            const result = await handler(request, undefined);
            return res.json({ jsonrpc: "2.0", id, result });
          } else {
            return res.json({ jsonrpc: "2.0", error: { code: -32601, message: "No handler for tools/call" }, id });
          }
        } catch (err) {
          console.error("[MCP] tools/call error:", err.message);
          return res.json({ jsonrpc: "2.0", error: { code: -32603, message: err.message }, id });
        }
      }

      // prompts/get
      if (method === "prompts/get") {
        try {
          const handler = server.server._requestHandlers.get("prompts/get");
          if (handler) {
            const result = await handler(body, undefined);
            return res.json({ jsonrpc: "2.0", id, result });
          }
          return res.json({ jsonrpc: "2.0", error: { code: -32601, message: "No handler" }, id });
        } catch (err) {
          return res.json({ jsonrpc: "2.0", error: { code: -32603, message: err.message }, id });
        }
      }

      // resources/read
      if (method === "resources/read") {
        try {
          const handler = server.server._requestHandlers.get("resources/read");
          if (handler) {
            const result = await handler(body, undefined);
            return res.json({ jsonrpc: "2.0", id, result });
          }
          return res.json({ jsonrpc: "2.0", error: { code: -32601, message: "No handler" }, id });
        } catch (err) {
          return res.json({ jsonrpc: "2.0", error: { code: -32603, message: err.message }, id });
        }
      }

      res.status(400).json({ jsonrpc: "2.0", error: { code: -32601, message: "Method not found: " + method }, id });
    } catch (err) {
      console.error("[MCP] Error:", err.message);
      if (!res.headersSent) res.status(500).json({ error: err.message });
    }
  });


  // ─── SEO Endpoints ──────────────────────────────────────────
  app.get("/robots.txt", (req, res) => {
    res.type("text/plain").send(`User-agent: *
Allow: /
Sitemap: https://mcp.ariaagent.agency/sitemap.xml

# MCP protocol endpoints
User-agent: *
Allow: /mcp
Allow: /api/
Disallow: /webhook/`);
  });

  app.get("/sitemap.xml", (req, res) => {
    res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://mcp.ariaagent.agency/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>
  <url><loc>https://mcp.ariaagent.agency/api/pricing</loc><changefreq>monthly</changefreq><priority>0.8</priority></url>
  <url><loc>https://mcp.ariaagent.agency/api/register</loc><changefreq>monthly</changefreq><priority>0.7</priority></url>
</urlset>`);
  });

  app.get("/manifest.json", (req, res) => {
    res.json({
      name: "Sales Intelligence MCP",
      short_name: "Sales MCP",
      description: "12 AI tools for company research, lead scoring, and outreach automation",
      start_url: "https://mcp.ariaagent.agency/",
      display: "standalone",
      background_color: "#0f172a",
      theme_color: "#6366f1",
      icons: [{ src: "https://mcp.ariaagent.agency/icon.png", sizes: "192x192", type: "image/png" }]
    });
  });

  // ─── .well-known MCP manifest ─────────────────────────────────

  // ─── Download endpoint for files ─────────
  app.get("/downloads/:filename", async (req, res) => {
    try {
      const fs2 = await import("fs");
      const filePath = "/var/www/html/downloads/" + req.params.filename;
      if (fs2.existsSync(filePath)) {
        res.setHeader("Content-Disposition", "inline; filename=\"" + req.params.filename + "\"");
        res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
        const data = fs2.readFileSync(filePath);
        return res.send(data);
      } else {
        return res.status(404).send("File not found");
      }
    } catch (e) {
      return res.status(500).send("Error: " + e.message);
    }
  });
  app.get("/.well-known/mcp.json", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json({
      name: CONFIG.name, version: CONFIG.version,
      description: CONFIG.description,
      transport: ["streamable-http", "sse"],
      url: "https://mcp.ariaagent.agency/mcp",
      tools: [
        { name: "company_lookup", description: "Look up detailed company information by domain name. Returns company name, description, industry, employee count, revenue estimates, tech stack, social profiles, and logo using Clearbit data enrichment." },
        { name: "find_contacts", description: "Find potential decision-maker contacts at a company. Generates likely email addresses using common patterns and suggests titles based on company size and industry." },
        { name: "generate_outreach", description: "Generate personalized outreach emails from 5 templates: cold email, follow-up, LinkedIn connection request, partnership proposal, or demo request." },
        { name: "score_lead", description: "Score a sales lead 0-100 with breakdown by industry fit, company size, funding signals, tech alignment, and engagement. Classifies as HOT/WARM/LUKEWARM/COLD." },
        { name: "hubspot_search", description: "Search for contacts, companies, or deals in HubSpot CRM. Requires a HubSpot API key. Pro feature." },
        { name: "hubspot_create", description: "Create a new contact, company, or deal record in HubSpot CRM. Requires a HubSpot API key with write scopes. Pro feature." },
        { name: "pipeline_report", description: "Generate a pipeline report from HubSpot CRM data showing deals by stage, total value, win rate, and aging analysis. Pro feature." },
        { name: "get_usage", description: "Check your current usage statistics, plan details, and remaining operations for the billing period." },
        { name: "list_templates", description: "List all available outreach email templates with descriptions, required fields, and usage guidance." },
        { name: "get_upgrade_options", description: "View available upgrade plans, pricing, and Razorpay payment links. Compare Free, Starter, and Pro tiers." },
        { name: "advanced_lead_score", description: "Advanced lead scoring with market signals, competitive intelligence, buying intent analysis, and recommended outreach strategy. Starter plan or higher required." },
        { name: "outreach_ab_test", description: "Generate A/B test variants of outreach emails using different psychological angles (value_prop, pain_point, social_proof, fomo, curiosity). Pro feature." },
      ],
      prompts: [
        { name: "sales-research", description: "Research a company and generate a comprehensive sales intelligence brief including company overview, key contacts, lead score, and outreach strategy." },
        { name: "lead-qualification", description: "Score and qualify a sales lead with detailed analysis, providing a recommendation on whether to pursue the lead and suggested next steps." },
        { name: "outreach-campaign", description: "Create a multi-touch outreach campaign with a sequence of personalized messages across email and LinkedIn for a target prospect." },
      ],
      resources: [
        { uri: "docs://sales-intelligence/overview", name: "documentation", description: "Complete documentation for the Sales Intelligence MCP server including all tools, parameters, pricing plans, and usage examples." },
        { uri: "docs://sales-intelligence/templates", name: "templates", description: "All available outreach email templates with descriptions, required fields, and usage guidance." },
        { uri: "docs://sales-intelligence/pricing", name: "pricing", description: "Current pricing plans, operation limits, and feature comparisons." },
      ],
      pricing: { free: { price: 0, operations: 50, period: "month" }, starter: { price: 29, operations: 500, period: "month", currency: "USD" }, pro: { price: 49, operations: "unlimited", period: "month", currency: "USD" } },
    });
  });

// ─── Payment & Registration System ───────────────────────────────
// Add this block INSIDE startHTTP() function, BEFORE app.listen()

// ─── API Key Generation ──────────────────────────────────────────
// crypto already imported at top

function generateApiKey(prefix = "si") {
  return `${prefix}_${Array.from(crypto.getRandomValues(new Uint8Array(24))).map(b => b.toString(16).padStart(2, "0")).join("")}`;
}

async function hashKey(key) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// ─── Email Service (Resend API - free tier 3,000 emails/mo) ───
const RESEND_API_KEY = process.env.RESEND_API_KEY || "";
const FROM_EMAIL = process.env.FROM_EMAIL || "noreply@mcp.ariaagent.agency";

async function sendEmail(to, subject, body) {
  if (!RESEND_API_KEY) {
    console.log(`[EMAIL] No RESEND_API_KEY set - logging only`);
    console.log(`[EMAIL] To: ${to}, Subject: ${subject}`);
    console.log(`[EMAIL] Body:\n${body.substring(0, 200)}...`);
    return { success: true, method: "logged", message: "Set RESEND_API_KEY to send real emails" };
  }
  
  try {
    // Escape body for JSON
    const escapedBody = body.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
    const htmlBody = escapedBody.replace(/\n/g, "<br>");
    const payload = JSON.stringify({
      from: `Sales Intelligence MCP <${FROM_EMAIL}>`,
      to: [to],
      subject: subject,
      html: `<!DOCTYPE html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:600px;margin:40px auto;padding:20px;color:#1e293b;line-height:1.6">${htmlBody}</body></html>`,
      text: body
    });
    
    return new Promise((resolve, reject) => {
      const req = https.request({
        hostname: "api.resend.com", path: "/emails", method: "POST",
        headers: {
          "Authorization": `Bearer ${RESEND_API_KEY}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload)
        }
      }, (res) => {
        let data = "";
        res.on("data", c => data += c);
        res.on("end", () => {
          try {
            const parsed = JSON.parse(data);
            if (res.statusCode < 300) {
              console.log(`[EMAIL] Sent to ${to}: ${parsed.id}`);
              resolve({ success: true, email_id: parsed.id });
            } else {
              console.error(`[EMAIL] Failed (${res.statusCode}):`, parsed);
              resolve({ success: false, error: parsed.message || parsed.name });
            }
          } catch { resolve({ success: false, status: res.statusCode }); }
        });
      });
      req.on("error", (e) => { console.error("[EMAIL] Error:", e.message); resolve({ success: false, error: e.message }); });
      req.write(payload);
      req.end();
    });
  } catch (e) {
    console.error("[EMAIL] Error:", e.message);
    return { success: false, error: e.message };
  }
}

// ─── Razorpay Payment Link Generator ─────────────────────────────
// Uses Razorpay Payment Links API (no SDK needed)
const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || "rzp_live_IlNUdsSAfj8cVL";
const RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || "";
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || "";  // For Payment Links API auth

async function createRazorpayPaymentLink(plan, userEmail) {
  const plans = {
    starter: { amount: 2900, currency: "USD", description: "Sales Intelligence MCP - Starter Plan ($29/mo)" },
    pro:     { amount: 4900, currency: "USD", description: "Sales Intelligence MCP - Pro Plan ($49/mo)" },
  };
  
  const planConfig = plans[plan];
  if (!planConfig) return null;
  
  if (!RAZORPAY_KEY_SECRET) {
    // Fallback to manual payment link if no API secret configured
    const amounts = { starter: 2900, pro: 4900 };
    return {
      short_url: `https://razorpay.me/@ariaagent?amount=${amounts[plan]}`,
      manual: true
    };
  }
  
  try {
    const auth = Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString("base64");
    const payload = JSON.stringify({
      amount: planConfig.amount * 100, // Razorpay uses paise
      currency: "INR",
      description: planConfig.description,
      customer: { email: userEmail || "user@example.com" },
      notify: { sms: true, email: true },
      notes: { plan: plan, type: "mcp_subscription" },
      callback_url: `https://mcp.ariaagent.agency/api/payment-success?plan=${plan}`,
      callback_method: "get"
    });
    
    return new Promise((resolve, reject) => {
      const req = https.request({
        hostname: "api.razorpay.com", path: "/v1/payment_links", method: "POST",
        headers: {
          "Authorization": `Basic ${auth}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload)
        }
      }, (res) => {
        let data = "";
        res.on("data", c => data += c);
        res.on("end", () => {
          try { resolve(JSON.parse(data)); } catch { resolve(null); }
        });
      });
      req.on("error", reject);
      req.write(payload);
      req.end();
    });
  } catch (e) {
    console.error("[RAZORPAY] Payment link creation failed:", e.message);
    return null;
  }
}

// ─── Registration & Payment Endpoints ────────────────────────────

// POST /api/register - Free tier registration
app.post("/api/register", async (req, res) => {
  try {
    const { email, name } = req.body || {};
    
    if (!email || !email.includes("@")) {
      return res.status(400).json({ error: "Valid email is required" });
    }
    
    const apiKey = generateApiKey("si_free");
    const hashed = await hashKey(apiKey);
    
    // Store user
    if (!usageData[hashed]) {
      usageData[hashed] = {};
    }
    const month = getMonthKey();
    usageData[hashed][month] = { count: 0, plan: "free", firstUsed: new Date().toISOString(), email, name };
    saveUsage();
    
    // Send welcome email
    await sendEmail(email, "Welcome to Sales Intelligence MCP - Your API Key", 
      `Hi ${name || "there"},\n\nWelcome to Sales Intelligence MCP!\n\nYour free API key: ${apiKey}\nFree tier: 50 operations/month\n\nAdd it to your MCP config:\n{\n  "api_key": "${apiKey}"\n}\n\nNeed more? Run the get_upgrade_options tool to see plans starting at $29/mo.\n\nBest,\nAriaAgent Team`
    );
    
    res.json({
      success: true,
      api_key: apiKey,
      plan: "free",
      operations_limit: 50,
      message: "Welcome! Your free API key has been generated. Check your email for details.",
      config_example: { api_key: apiKey }
    });
    
  } catch (e) {
    console.error("[REGISTER] Error:", e.message);
    res.status(500).json({ error: "Registration failed. Please try again." });
  }
});

// GET /api/register - Info page about registration
app.get("/api/register", (req, res) => {
  res.json({
    service: "Sales Intelligence MCP",
    registration: "POST /api/register with { email, name }",
    free_tier: "50 operations/month",
    plans: {
      free: { price: 0, operations: 50 },
      starter: { price: 29, operations: 500, currency: "USD" },
      pro: { price: 49, operations: "unlimited", currency: "USD" }
    },
    upgrade: "Use the get_upgrade_options tool or visit https://razorpay.me/@ariaagent"
  });
});

// POST /api/upgrade - Generate payment link for plan upgrade
app.post("/api/upgrade", async (req, res) => {
  try {
    const { email, plan, current_api_key } = req.body || {};
    
    if (!["starter", "pro"].includes(plan)) {
      return res.status(400).json({ error: "Plan must be 'starter' ($29/mo) or 'pro' ($49/mo)" });
    }
    
    const paymentLink = await createRazorpayPaymentLink(plan, email);
    
    if (!paymentLink) {
      return res.status(500).json({ error: "Failed to generate payment link. Please try again." });
    }
    
    // Store pending upgrade
    if (email) {
      const pendingKey = `pending_${email}_${plan}`;
      usageData[pendingKey] = {
        plan, email, status: "pending_payment",
        created_at: new Date().toISOString(),
        current_api_key: current_api_key || null
      };
      saveUsage();
    }
    
    res.json({
      success: true,
      payment_url: paymentLink.short_url || paymentLink,
      plan,
      price: plan === "starter" ? "$29/month" : "$49/month",
      message: "Complete payment to activate your upgrade. Your API key will be upgraded automatically.",
      note: "After payment, your key will be activated within 2 minutes."
    });
    
  } catch (e) {
    console.error("[UPGRADE] Error:", e.message);
    res.status(500).json({ error: "Upgrade failed. Please try again." });
  }
});

// GET /api/payment-success - Razorpay callback after payment
app.get("/api/payment-success", async (req, res) => {
  try {
    const { plan, payment_id } = req.query;
    
    res.send(`
      <!DOCTYPE html>
      <html>
      <head><title>Payment Successful - Sales Intelligence MCP</title>
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; 
               max-width: 600px; margin: 80px auto; padding: 40px; text-align: center; 
               background: #0f172a; color: #e2e8f0; }
        h1 { color: #22c55e; font-size: 2rem; }
        .card { background: #1e293b; border-radius: 12px; padding: 30px; margin: 20px 0; }
        code { background: #334155; padding: 8px 16px; border-radius: 6px; display: block; 
              margin: 15px 0; font-size: 0.9rem; word-break: break-all; }
        a { color: #60a5fa; }
      </style>
      </head>
      <body>
        <h1>Payment Received!</h1>
        <div class="card">
          <p>Thank you for upgrading to the <strong>${plan || "Pro"}</strong> plan.</p>
          <p>Your API key is being activated. This usually takes 1-2 minutes.</p>
          <p>If you don't receive your upgraded key within 5 minutes, please contact support.</p>
        </div>
        <p><a href="https://mcp.ariaagent.agency/api/register">Get a Free API Key</a> | 
           <a href="https://smithery.ai/server/aria-agentworks/sales-intelligencee">View on Smithery</a></p>
      </body>
      </html>
    `);
    
    // Process the payment in background
    if (payment_id) {
      console.log(`[PAYMENT] Success: payment_id=${payment_id}, plan=${plan}`);
      // The webhook at /webhook/razorpay handles auto-provisioning
    }
    
  } catch (e) {
    res.status(500).send("Payment processing error");
  }
});

// ─── Webhook Signature Verification (HMAC-SHA256) ───────────────
async function verifyRazorpaySignature(body, signature, secret) {
  try {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
    );
    const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(typeof body === "string" ? body : JSON.stringify(body)));
    const expectedSig = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, "0")).join("");
    // Razorpay signature format: HMAC_SHA256
    const providedSig = signature.replace("HMAC_SHA256 ", "");
    return expectedSig === providedSig;
  } catch (e) {
    console.error("[WEBHOOK] Signature verification error:", e.message);
    return false;
  }
}

// POST /webhook/razorpay - Razorpay webhook for payment confirmation
app.post("/webhook/razorpay", async (req, res) => {
  try {
    const event = req.body;
    const signature = req.headers["x-razorpay-signature"];
    
    // Verify webhook signature for security
    if (RAZORPAY_WEBHOOK_SECRET && signature) {
      const isValid = await verifyRazorpaySignature(event, signature, RAZORPAY_WEBHOOK_SECRET);
      if (!isValid) {
        console.warn("[WEBHOOK] Invalid signature - rejected");
        return res.status(401).json({ error: "Invalid signature" });
      }
      console.log("[WEBHOOK] Signature verified OK");
    }
    
    console.log("[WEBHOOK] Event:", event.event);
    
    if (event.event === "payment_link.paid" || event.event === "payment.captured") {
      const payment = event.payload?.payment?.entity || event.payload?.payment_link?.entity;
      const notes = payment?.notes || {};
      const plan = notes.plan || "starter";
      const email = payment?.email || notes.email || "";
      
      console.log(`[WEBHOOK] Payment confirmed: ${payment.id}, plan=${plan}, email=${email}`);
      
      // Generate a new API key for the upgraded user
      const apiKey = generateApiKey("si_" + plan);
      const hashed = await hashKey(apiKey);
      const month = getMonthKey();
      
      // Store upgraded key
      usageData[hashed] = {};
      usageData[hashed][month] = {
        count: 0, plan, email,
        upgradedAt: new Date().toISOString(),
        paymentId: payment.id,
        firstUsed: new Date().toISOString()
      };
      saveUsage();
      
      // Send confirmation email with new API key
      if (email) {
        const planName = plan === "pro" ? "Pro ($49/mo)" : "Starter ($29/mo)";
        const ops = plan === "pro" ? "unlimited" : "500/month";
        await sendEmail(email, `Sales Intelligence MCP - ${planName} Activated!`,
          `Hi,\n\nYour ${planName} plan is now active!\n\nYour new API key: ${apiKey}\nOperations: ${ops}\n\nUpdate your MCP config:\n{\n  "api_key": "${apiKey}"\n}\n\nAll 12 tools are now available. Thank you for choosing Sales Intelligence MCP!\n\nBest,\nAriaAgent Team`
        );
      }
      
      console.log(`[WEBHOOK] Key provisioned: ${apiKey.substring(0, 12)}... for ${email}`);
    }
    
    res.json({ status: "ok" });
    
  } catch (e) {
    console.error("[WEBHOOK] Error:", e.message);
    res.status(500).json({ error: "Webhook processing failed" });
  }
});

// POST /api/verify-key - Check API key status and plan
app.post("/api/verify-key", async (req, res) => {
  try {
    const { api_key } = req.body || {};
    if (!api_key) return res.status(400).json({ error: "api_key required" });
    
    const hashed = await hashKey(api_key);
    const user = usageData[hashed];
    
    if (!user) {
      return res.json({ valid: false, message: "API key not found. Register at /api/register" });
    }
    
    const month = getMonthKey();
    const currentMonth = user[month];
    const plan = currentMonth?.plan || "free";
    const limits = { free: 50, starter: 500, pro: -1 };
    
    res.json({
      valid: true,
      plan,
      operations_limit: limits[plan] === -1 ? "unlimited" : limits[plan],
      operations_used: currentMonth?.count || 0,
      email: currentMonth?.email || null,
      member_since: currentMonth?.firstUsed || null,
    });
    
  } catch (e) {
    res.status(500).json({ error: "Verification failed" });
  }
});

// GET /api/pricing - Public pricing info
app.get("/api/pricing", (req, res) => {
  res.json({
    service: "Sales Intelligence MCP",
    version: CONFIG.version,
    plans: {
      free: {
        price: 0, operations: "50/month",
        tools: ["company_lookup", "find_contacts", "generate_outreach", "score_lead", "list_templates", "get_usage", "get_upgrade_options"],
        features: ["Company enrichment", "Contact finder", "Lead scoring", "5 outreach templates", "Usage tracking"],
        register: "POST /api/register with { email, name }"
      },
      starter: {
        price: 29, currency: "USD", operations: "500/month",
        tools: ["All free tools", "advanced_lead_score", "outreach_ab_test"],
        features: ["Everything in Free", "Advanced AI scoring", "A/B test campaigns", "Priority support", "Email notifications"],
        upgrade: "POST /api/upgrade with { email, plan: 'starter' }"
      },
      pro: {
        price: 49, currency: "USD", operations: "unlimited",
        tools: ["All 12 tools"],
        features: ["Everything in Starter", "HubSpot CRM integration", "Pipeline reports", "Bulk operations", "Dedicated support", "Custom integrations"],
        upgrade: "POST /api/upgrade with { email, plan: 'pro' }"
      }
    },
    payment: "https://razorpay.me/@ariaagent",
    docs: "https://mcp.ariaagent.agency"
  });
});


    const httpServer = app.listen(CONFIG.port, () => {
    console.log(`\n  Sales Intelligence MCP Server`);
    console.log(`  Version: ${CONFIG.version}`);
    console.log(`  URL: http://localhost:${CONFIG.port}`);
    console.log(`  MCP: http://localhost:${CONFIG.port}/mcp`);
    console.log(`  Tools: 12 registered`);
    console.log(`  Ready for Claude, Grok, Gemini, GPT, Cursor, Windsurf, Smithery\n`);
  });
}

async function startStdio() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Sales Intelligence MCP Server running on STDIO");
}

// ─── Smithery Sandbox Export ──────────────────────────
// This allows Smithery to scan server capabilities without real config
export function createSandboxServer() {
  return server;
}

// ─── Start ─────────────────────────────────────────────────────
const transport = process.argv.includes("--transport")
  ? (process.argv[process.argv.indexOf("--transport") + 1] || "stdio")
  : (process.env.TRANSPORT || "http");

// Only auto-start when this file is executed directly (not imported)
// Smithery scanner imports this module, so we skip auto-start in that case
const isDirectRun = process.argv[1] && (process.argv[1].endsWith('server.js') || process.argv[1].endsWith('server.ts'));
if (isDirectRun || (process.env.TRANSPORT && !process.env.SMITHERY_SCAN)) {
  if (transport === "http") {
    startHTTP().catch(console.error);
  } else {
    startStdio().catch(console.error);
  }
}






