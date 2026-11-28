-- Give access tokens issued before refresh-token support a public authorization ID.
UPDATE mcp_tokens SET family_id=lower(hex(randomblob(16))) WHERE family_id IS NULL;
