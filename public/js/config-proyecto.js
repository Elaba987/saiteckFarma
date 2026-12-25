// config-proyecto.js - ÚNICO archivo que se edita para conectar SaiTeck Farma
// con su propio proyecto de Firebase. Los valores salen de la consola de Firebase:
// Configuración del proyecto → Tus apps → App web → Configuración del SDK.
// Son datos públicos del navegador, no contraseñas; la seguridad la dan
// firestore.rules y las Cloud Functions. Paso a paso en README.md.
//
// En la propia computadora (localhost) la app usa los emuladores de Firebase con
// datos de prueba y no necesita nada de esto.

window.CONFIG_PROYECTO = {
  firebase: {
    apiKey:            'AIzaSyA3LB2DLDo2_A7JyncwdbfP9fQoXUGWRQw',
    authDomain:        'saiteck-farma.firebaseapp.com',
    projectId:         'saiteck-farma',
    messagingSenderId: '619699114731',
    appId:             '1:619699114731:web:26208e96ae86560776a4ae'
  },

  // Región donde se publican las Cloud Functions
  region: 'us-central1',

  // Contacto que se muestra al negocio (opcional)
  soporte: '',

  // Página con los planes; vacío = no se muestra el botón «Actualizar a Pro»
  urlPlanes: '',

  // Tus páginas de contacto, términos y aviso legal (https://…); vacío = no se muestran
  enlaces: { contacto: '', terminos: '', avisoLegal: '' },

  // false: en localhost también se usa el proyecto real de arriba
  emuladoresEnLocal: true
};
