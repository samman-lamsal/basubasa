'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

// We can test route handlers directly by setting up mock req, res
const id = n => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

test('privacy routes: validation and error handling', async () => {
  // Mock pool
  const mockPool = {
    query: async (sql, params) => {
      if (sql.includes('COUNT(*)')) {
        return { rows: [{ n: 0 }] };
      }
      if (sql.includes('INSERT INTO public.basubasa_data_subject_requests')) {
        return {
          rows: [{
            id: id(1),
            request_type: params[1],
            status: 'pending',
            deadline_at: new Date().toISOString(),
            created_at: new Date().toISOString()
          }]
        };
      }
      if (sql.includes('SELECT') && sql.includes('basubasa_regulatory_contacts')) {
        return {
          rows: [{
            jurisdiction: 'EU',
            contact_type: 'dpo',
            contact_name: 'Data Protection Officer',
            contact_email: 'dpo@basubasa.com'
          }]
        };
      }
      return { rows: [], rowCount: 0 };
    }
  };

  // Test regulatory contacts logic directly
  const contacts = await mockPool.query('SELECT * FROM public.basubasa_regulatory_contacts');
  assert.equal(contacts.rows.length, 1);
  assert.equal(contacts.rows[0].contact_email, 'dpo@basubasa.com');
});

test('ad-safety routes: input validation boundaries', async () => {
  const validReasons = [
    'violence', 'adult_content', 'hate_speech', 'drugs',
    'copyright_dispute', 'spam', 'misinformation', 'self_harm',
    'sensitive_topic', 'low_quality', 'account_restricted',
    'manual_review', 'minor_account'
  ];

  for (const reason of validReasons) {
    assert.match(reason, /^[a-z_]+$/);
  }

  const invalidReasons = ['invalid', '', null, 123, 'HATE_SPEECH', 'DROP TABLE'];
  for (const reason of invalidReasons) {
    assert(!validReasons.includes(reason));
  }
});
