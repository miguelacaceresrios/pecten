# Pecten

Todas las páginas de tu web, vivas y en una sola pantalla mientras editas.

## Uso

1. Abre la carpeta del proyecto en VS Code.
2. `Ctrl+K` y luego `Shift+V`, o **Pecten: Ver todas las páginas** en la paleta.

Pecten busca el servidor del proyecto. Si está apagado, ofrece encenderlo. Si el proyecto es HTML suelto, lo sirve sin instalar nada.

## En el panel

- Pulsa el nombre de una página para ampliarla. Ahí puedes **Comparar tamaños** y pasar de una a otra con las flechas. `Esc` vuelve a todas.
- La caja de texto filtra. Si escribes una ruta que empieza por `/` y pulsas `Enter`, la añade.
- **Seguir archivo** va a la página del archivo que editas.
- **Oscuro** cambia `prefers-color-scheme`. No afecta a webs que cambian de tema con una clase propia.

## Qué detecta

Next.js, Nuxt, Astro, SvelteKit, Razor Pages, MVC, Blazor, React Router, Vue Router, Angular y HTML. En lo demás, usa los enlaces de la portada. Las rutas con parámetros se listan aparte para que les pongas un valor.

## Ajustes

| Ajuste | Para qué |
|---|---|
| `pecten.url` | Fijar la URL del servidor |
| `pecten.routes` | Sumar rutas, por ejemplo `/producto/42` |
| `pecten.exclude` | Ocultar rutas, por ejemplo `/admin*` |

## Límites

- Las páginas se ven a través de un proxy local. Si el frontend llama con URL absoluta a una API en otro puerto, su CORS debe aceptar ese origen.
- Los inicios de sesión externos (Google, Microsoft) no funcionan dentro de los paneles.
- Las cookies que crea el JavaScript de la página pueden no guardarse; las del servidor sí, y se comparten entre paneles.
- En MVC se leen las vistas y los atributos `[Route]` y `[HttpGet]`. Las rutas definidas con `MapControllerRoute` se añaden con `pecten.routes`.

## Desarrollo

```
npm install
npm test
npm run package
```
