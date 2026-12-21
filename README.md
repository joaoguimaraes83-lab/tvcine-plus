# TVCine+ Estreias

Addon de catálogo Stremio/Nuvio/Arvio com as estreias e novidades públicas
dos Canais TVCine / TVCine+.

- Fonte pública: sitemap e páginas de filmes/séries de tvcine.pt.
- Não é a biblioteca completa do TVCine+ (não está pública) e não reproduz
  conteúdos com conta NOS: é um catálogo de estreias que se atualiza sozinho.
- Cache de 12 horas. Catálogos: TVCine+ Estreias, TVCine+ Filmes, TVCine+ Séries.
- Opcional: variável de ambiente `TMDB_API_KEY` (só no painel do Render)
  para mapear títulos para IDs IMDb e as fontes/legendas encontrarem o filme.
- Deploy: Render (render.yaml incluído). Manifest: `/manifest.json`.
