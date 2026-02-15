import express from 'express';
import puppeteer from 'puppeteer';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { createClient } from '@supabase/supabase-js';

// Apply stealth plugin
import puppeteerDefault from 'puppeteer-extra';
puppeteerDefault.use(StealthPlugin());

const app = express();
app.use(express.json());

// CORS for your frontend
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// Health check (important for Render)
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.get('/', (req, res) => {
  res.json({ 
    message: 'FSBO Scraper API',
    endpoints: {
      health: 'GET /',
      scrape: 'POST /scrape { city, state, limit }'
    }
  });
});

// Main scraping endpoint
app.post('/scrape', async (req, res) => {
  const { city, state, limit = 50 } = req.body;

  if (!city || !state) {
    return res.status(400).json({ error: 'City and state required' });
  }

  console.log(`[${new Date().toISOString()}] Scraping: ${city}, ${state} (limit: ${limit})`);

  try {
    // Launch Puppeteer with stealth
    const browser = await puppeteerDefault.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--no-zygote',
        '--disable-gpu'
      ]
    });

    const page = await browser.newPage();
    
    // Set realistic viewport
    await page.setViewport({ width: 1920, height: 1080 });
    
    // Set user agent
    await page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    );

    // Build FSBO search URL
    const searchUrl = `https://www.fsbo.com/listings/search/results/?state=${state.toUpperCase()}&city=${encodeURIComponent(city)}&sort=newest`;
    
    console.log(`Navigating to: ${searchUrl}`);
    await page.goto(searchUrl, { waitUntil: 'networkidle2', timeout: 30000 });
    
    // Wait a bit for page to load
    await page.waitForTimeout(2000);

    // Extract listing URLs
    const listingUrls = await page.evaluate(() => {
      const links = Array.from(document.querySelectorAll('a[href*="/listings/listings/show/id/"]'));
      return links
        .map(link => link.href)
        .filter((url, index, self) => self.indexOf(url) === index) // unique
        .slice(0, 100); // Max 100 URLs
    });

    console.log(`Found ${listingUrls.length} listing URLs`);

    if (listingUrls.length === 0) {
      await browser.close();
      return res.json({
        success: true,
        leads: [],
        message: 'No listings found for this city'
      });
    }

    // Scrape each listing
    const leads = [];
    const maxToScrape = Math.min(listingUrls.length, limit * 2); // Oversample

    for (let i = 0; i < maxToScrape && leads.length < limit; i++) {
      const url = listingUrls[i];
      
      try {
        console.log(`[${i + 1}/${maxToScrape}] Scraping: ${url.slice(0, 60)}...`);
        
        await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
        await page.waitForTimeout(2000);

        // Extract listing data
        const listing = await page.evaluate((listingUrl) => {
          const text = document.body.innerText;
          
          // Extract phone
          const phoneRegex = /(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/g;
          const phones = text.match(phoneRegex) || [];
          const phone = phones[0] || null;
          
          // Extract address
          const addressMatch = text.match(/\d{1,6}\s+[^\n,]{3,60},\s*[A-Za-z\s.'-]+,\s*[A-Z]{2}(?:\s+\d{5})?/);
          const address = addressMatch ? addressMatch[0] : null;
          
          // Extract price
          const priceMatch = text.match(/\$\s?\d{1,3}(?:,\d{3})+/);
          const price = priceMatch ? parseInt(priceMatch[0].replace(/\D/g, '')) : null;
          
          // Extract beds
          const bedsMatch = text.match(/(\d+)\s*(?:bed|br)/i);
          const beds = bedsMatch ? parseInt(bedsMatch[1]) : null;
          
          // Extract baths
          const bathsMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:bath|ba)/i);
          const baths = bathsMatch ? parseFloat(bathsMatch[1]) : null;
          
          // Extract sqft
          const sqftMatch = text.match(/(\d{1,3}(?:,\d{3})*)\s*(?:sq\.?\s*ft|sqft)/i);
          const area_sqft = sqftMatch ? parseInt(sqftMatch[1].replace(/,/g, '')) : null;
          
          // Extract owner name
          const ownerMatch = text.match(/Contact:?\s*([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/);
          const owner_name = ownerMatch ? ownerMatch[1] : null;
          
          // Extract description (first 500 chars)
          const description = text.slice(0, 500);
          
          return {
            owner_phone: phone,
            owner_name,
            property_address: address || listingUrl,
            price,
            beds,
            baths,
            area_sqft,
            description,
            listing_url: listingUrl
          };
        }, url);

        // Only add if has phone
        if (listing.owner_phone) {
          leads.push({
            ...listing,
            owner_email: null,
            city: city,
            state: state,
            state_code: state,
            zip: null,
            property_type: 'Single Family',
            area_acres: null,
            source: 'FSBO.com',
            status: 'New',
            lead_score: 40,
            motivation_flags: [],
            listing_date: null
          });
          
          console.log(`✅ Lead #${leads.length}: ${listing.owner_name || 'Unknown'} - ${listing.owner_phone}`);
        } else {
          console.log(`❌ No phone found, skipping`);
        }

        // Delay between requests (be nice to FSBO.com)
        await page.waitForTimeout(5000); // 5 second delay

      } catch (error) {
        console.warn(`Error scraping ${url}:`, error.message);
        continue;
      }

      // Stop if we have enough
      if (leads.length >= limit) break;
    }

    await browser.close();

    console.log(`Scraping complete: ${leads.length} leads found`);

    // Save to Supabase if configured
    if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
      try {
        const supabase = createClient(
          process.env.SUPABASE_URL,
          process.env.SUPABASE_SERVICE_ROLE_KEY
        );

        // Check for existing leads
        const addresses = leads.map(l => l.property_address);
        const { data: existing } = await supabase
          .from('owner_leads')
          .select('property_address, owner_phone')
          .in('property_address', addresses);

        const existingSet = new Set(
          (existing || []).map(e => `${e.property_address}|${e.owner_phone}`)
        );

        // Filter out duplicates
        const newLeads = leads.filter(
          lead => !existingSet.has(`${lead.property_address}|${lead.owner_phone}`)
        );

        // Insert new leads
        if (newLeads.length > 0) {
          const { error } = await supabase
            .from('owner_leads')
            .insert(newLeads);

          if (error) {
            console.error('Supabase insert error:', error);
          } else {
            console.log(`Saved ${newLeads.length} new leads to Supabase`);
          }
        }

        res.json({
          success: true,
          scanned: leads.length,
          leadsSaved: newLeads.length,
          leadsWithPhone: leads.length,
          leads: leads
        });

      } catch (dbError) {
        console.error('Database error:', dbError);
        // Still return leads even if DB fails
        res.json({
          success: true,
          scanned: leads.length,
          leadsSaved: 0,
          leadsWithPhone: leads.length,
          leads: leads,
          warning: 'Database save failed'
        });
      }
    } else {
      // No Supabase configured, just return leads
      res.json({
        success: true,
        scanned: leads.length,
        leadsSaved: 0,
        leadsWithPhone: leads.length,
        leads: leads
      });
    }

  } catch (error) {
    console.error('Scraping error:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 FSBO Scraper API running on port ${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/health`);
  console.log(`Scrape endpoint: POST http://localhost:${PORT}/scrape`);
});
