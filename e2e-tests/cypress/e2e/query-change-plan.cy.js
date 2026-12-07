const localconfig = require('../../.localconfig');

Cypress.config('defaultCommandTimeout', 30000);

Cypress.on('uncaught:exception', err => {
  if (err.message.includes("Failed to execute 'importScripts' on 'WorkerGlobalScope'")) {
    return false;
  }
  return true;
});

beforeEach(() => {
  cy.visit('http://localhost:3000');
  cy.viewport(1400, 1000);
});

describe('Query result change plan', () => {
  it('explains joined alias targets and executes confirmed updates', () => {
    if (!localconfig.sqlite) {
      cy.log('SQLite E2E fixture is disabled in .localconfig');
      return;
    }

    cy.contains('Sqlite-connection').click();
    cy.testid('TabsPanel_buttonNewObject').click();
    cy.testid('NewObjectModal_query').click();
    cy.wait(1000);

    const sql = `
      SELECT
        c.customer_id AS customer_key,
        c.first_name AS customer_alias,
        o.order_id AS order_key,
        o.card_type AS order_alias
      FROM customers c
      INNER JOIN orders o ON c.customer_id = o.customer_id
      WHERE (c.customer_id = 1 AND o.order_id = 1)
         OR (c.customer_id = 2 AND o.order_id = 2)
      ORDER BY c.customer_id, o.order_id
    `;
    cy.get('body').type(sql);
    cy.testid('QueryTab_executeButton').click();
    cy.contains('Query execution finished').should('be.visible');
    cy.contains('Allan').should('be.visible');

    // Edit the first alias column from customers.
    cy.contains('Allan').click();
    cy.contains('Allan').click();
    cy.get('body').realType('Allan Plan{enter}');

    // Edit the second alias column from orders in the first result row.
    cy.contains('Visa').first().click();
    cy.contains('Visa').first().click();
    cy.get('body').realType('MC Plan{enter}');

    cy.testid('ResultTabs_saveResult').should('be.visible').click();

    cy.testid('QueryChangePlanModal_summary').should('be.visible');
    cy.testid('QueryChangePlanModal_columnTargets')
      .should('contain.text', 'customers')
      .and('contain.text', 'orders')
      .and('contain.text', 'customer_alias')
      .and('contain.text', 'order_alias');
    cy.testid('QueryChangePlanModal_sql')
      .should('contain.text', 'UPDATE')
      .and('contain.text', 'customer_name')
      .and('contain.text', 'card_type');
    cy.testid('QueryChangePlanModal_confirm').click();

    cy.contains('Result changes saved').should('be.visible');
    cy.contains('Allan Plan').should('be.visible');
    cy.contains('MC Plan').should('be.visible');
  });
});
